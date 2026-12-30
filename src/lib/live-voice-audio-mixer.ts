/**
 * Mixed Live Voice audio pipeline combining the local physical microphone with
 * optional external application audio, unified global Mute, and reference-aware
 * adaptive echo suppression on the external application branch.
 */

export interface LiveVoiceInputLevels {
  mic: number;
  app: number;
  combined: number;
}

const ECHO_SETTINGS = {
  /** Sliding window (ms) to remember Clanky's recent outgoing speech for round-trip echo delay. */
  echoWindowMs: 1_000,
  /** Minimum reference RMS treated as active Clanky speech. */
  refActiveThreshold: 0.012,
  /** Expected upper bound of echo return relative to recent Clanky reference peak. */
  echoReturnRatio: 0.85,
  /** Floor for echo suppression ceiling when Clanky is actively speaking. */
  minEchoCeiling: 0.015,
  /** Ratio above recent reference peak that qualifies as envelope double-talk / barge-in. */
  doubleTalkRatio: 1.35,
  /** Absolute minimum app-audio RMS required to break through as envelope barge-in while Clanky speaks. */
  minDoubleTalkRms: 0.055,
  /** Residual gain while suppressing echo (0 = full mute of echo return). */
  suppressedGain: 0.0,
  /** Attack time constant (ms) when ducking echo. */
  attackMs: 12,
  /** Release time constant (ms) when restoring unity gain after echo window expires. */
  releaseMs: 110,
  /** Internal sample rate (Hz) used for lag tracking and NLMS echo subtraction. */
  aecSampleRate: 8_000,
  /** Number of adaptive FIR filter taps at aecSampleRate. */
  nlmsTaps: 64,
  /** NLMS normalized step size (0 < mu <= 1). */
  nlmsStepSize: 0.6,
} as const;

const NLMS_PRE_TAPS = 16;
const NLMS_EPS = 1e-4;
const LINEAR_BARGE_IN_MIN_RMS = 0.022;
const LINEAR_BARGE_IN_MAX_RESIDUAL_CORR = 0.32;
const LINEAR_BARGE_IN_MIN_RESIDUAL_RATIO = 0.32;
const LAG_SEARCH_STEP = 4; // 0.5 ms at 8 kHz (narrow enough to never step over speech correlation peaks)

export function computeRms(samples: ArrayLike<number>): number {
  if (!samples.length) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const sample = samples[i] ?? 0;
    sumSq += sample * sample;
  }
  return Math.sqrt(sumSq / samples.length);
}

function normalizeMeterLevel(rms: number): number {
  if (!Number.isFinite(rms) || rms <= 0.004) return 0;
  // Perceptual curve: quiet voice (~0.02 RMS) ~ 0.25, normal speech (~0.08) ~ 0.6, loud (~0.25+) -> 1.0.
  const scaled = Math.min(1, Math.pow(rms / 0.22, 0.55));
  return Math.round(scaled * 100) / 100;
}

/**
 * Delay-tracking adaptive NLMS echo canceller + residual suppressor for external app audio.
 * Captures Clanky's outgoing audio PCM over a ~1 s circular history so delayed echo returning
 * through Teams/Meet/Zoom is linearly subtracted while allowing lower-volume remote double-talk
 * (barge-in) to pass through cleanly; falls back gracefully to reference-aware envelope suppression
 * on heavily transcoded/non-linear echo or RMS-only telemetry.
 */
export class AppAudioEchoSuppressor {
  private readonly opts = ECHO_SETTINGS;
  private readonly refHistory: Array<{ rms: number; dtMs: number }> = [];
  private refWindowTotalMs = 0;
  private readonly refRingSize: number;
  private readonly refRing: Float32Array;
  private refWritePos = 0;
  private refSampleCount = 0;
  private readonly refDownsampler: StreamingBoxcarDownsampler;
  private readonly nearDownsampler: StreamingBoxcarDownsampler;
  private readonly weights: Float32Array;
  private estimatedLagSamples = 0;
  private lagLocked = false;
  private currentGain = 1.0;

  constructor() {
    const ringSamples = Math.max(
      this.opts.nlmsTaps * 4,
      Math.ceil(((this.opts.echoWindowMs + 150) / 1000) * this.opts.aecSampleRate),
    );
    this.refRingSize = ringSamples;
    this.refRing = new Float32Array(ringSamples);
    this.refDownsampler = new StreamingBoxcarDownsampler(this.opts.aecSampleRate);
    this.nearDownsampler = new StreamingBoxcarDownsampler(this.opts.aecSampleRate);
    this.weights = new Float32Array(this.opts.nlmsTaps);
  }

  pushReferenceRms(rms: number, dtMs: number): void {
    const safeRms = Number.isFinite(rms) && rms > 0 ? rms : 0;
    const safeDt = Number.isFinite(dtMs) && dtMs > 0 ? Math.min(dtMs, 250) : 20;
    this.refHistory.push({ rms: safeRms, dtMs: safeDt });
    this.refWindowTotalMs += safeDt;
    while (this.refHistory.length > 1 && this.refWindowTotalMs - this.refHistory[0]!.dtMs >= this.opts.echoWindowMs) {
      const dropped = this.refHistory.shift()!;
      this.refWindowTotalMs -= dropped.dtMs;
    }
  }

  pushReferenceSamples(samples: ArrayLike<number>, sampleRate: number): void {
    const rms = computeRms(samples);
    const dtMs = sampleRate > 0 ? (samples.length / sampleRate) * 1000 : 20;
    this.pushReferenceRms(rms, dtMs);
    if (samples.length > 0 && sampleRate > 0) {
      this.appendReferencePcm(samples, sampleRate);
    }
  }

  private appendReferencePcm(samples: ArrayLike<number>, sampleRate: number): void {
    const downsampled = this.refDownsampler.process(samples, sampleRate);
    const ring = this.refRing;
    const size = this.refRingSize;
    let write = this.refWritePos;
    for (let i = 0; i < downsampled.length; i += 1) {
      const val = downsampled[i]!;
      ring[write] = Number.isFinite(val) ? val : 0;
      write = (write + 1) % size;
    }
    this.refWritePos = write;
    this.refSampleCount = Math.min(size, this.refSampleCount + downsampled.length);
  }

  private readRefDelayed(samplesAgo: number): number {
    if (samplesAgo < 0 || samplesAgo >= this.refSampleCount) return 0;
    let idx = this.refWritePos - 1 - samplesAgo;
    while (idx < 0) idx += this.refRingSize;
    return this.refRing[idx % this.refRingSize] ?? 0;
  }

  private estimateLag(nearEnd: Float32Array): { lag: number; corr: number } {
    const M = nearEnd.length;
    const maxLag = Math.min(
      this.refSampleCount - M - this.opts.nlmsTaps,
      Math.floor((this.opts.echoWindowMs / 1000) * this.opts.aecSampleRate),
    );
    if (maxLag < 0 || M < 16) return { lag: this.estimatedLagSamples, corr: 0 };

    let nearEnergy = 0;
    for (let n = 0; n < M; n += 1) {
      const v = nearEnd[n]!;
      nearEnergy += v * v;
    }
    if (nearEnergy < 1e-6) return { lag: this.estimatedLagSamples, corr: 0 };

    const evalLag = (lag: number): number => {
      let dot = 0;
      let refEnergy = 0;
      for (let n = 0; n < M; n += 1) {
        // nearEnd[n] corresponds to (M - 1 - n) samples ago; delayed by `lag` samples.
        const r = this.readRefDelayed(lag + (M - 1 - n));
        dot += nearEnd[n]! * r;
        refEnergy += r * r;
      }
      if (refEnergy < 1e-6) return 0;
      return Math.abs(dot) / Math.sqrt(nearEnergy * refEnergy);
    };

    let bestLag = this.estimatedLagSamples;
    const currentCorr = bestLag <= maxLag ? evalLag(bestLag) : 0;
    let bestCorr = currentCorr;

    // Once locked, search a local +/-8 ms window around the locked lag first so worklet/CoreAudio
    // chunk quantization jitter (e.g. 44.1 kHz / 48 kHz vs 24 kHz) tracks the exact sample peak
    // without falsely unlocking or resetting converged filter weights.
    if (this.lagLocked) {
      const localStart = Math.max(0, bestLag - 64);
      const localEnd = Math.min(maxLag, bestLag + 64);
      for (let lag = localStart; lag <= localEnd; lag += 2) {
        const c = evalLag(lag);
        if (c > bestCorr) {
          bestCorr = c;
          bestLag = lag;
        }
      }
      const refineStart = Math.max(0, bestLag - 2);
      const refineEnd = Math.min(maxLag, bestLag + 2);
      for (let lag = refineStart; lag <= refineEnd; lag += 1) {
        const c = evalLag(lag);
        if (c > bestCorr) {
          bestCorr = c;
          bestLag = lag;
        }
      }
      if (bestCorr >= 0.35) {
        this.estimatedLagSamples = bestLag;
        return { lag: this.estimatedLagSamples, corr: bestCorr };
      }
    }

    // Coarse search across the full RTT window when unlocked or local tracking lost correlation.
    let scanLag = bestLag;
    let scanCorr = bestCorr;
    for (let lag = 0; lag <= maxLag; lag += LAG_SEARCH_STEP) {
      const c = evalLag(lag);
      if (c > scanCorr) {
        scanCorr = c;
        scanLag = lag;
      }
    }
    // Fine refinement +/- LAG_SEARCH_STEP around coarse peak at 1-sample resolution.
    const fineStart = Math.max(0, scanLag - LAG_SEARCH_STEP);
    const fineEnd = Math.min(maxLag, scanLag + LAG_SEARCH_STEP);
    for (let lag = fineStart; lag <= fineEnd; lag += 1) {
      const c = evalLag(lag);
      if (c > scanCorr) {
        scanCorr = c;
        scanLag = lag;
      }
    }
    if (scanCorr >= (this.lagLocked ? 0.55 : 0.50)) {
      if (Math.abs(scanLag - this.estimatedLagSamples) > NLMS_PRE_TAPS) {
        this.weights.fill(0);
      }
      this.estimatedLagSamples = scanLag;
      this.lagLocked = true;
      return { lag: this.estimatedLagSamples, corr: scanCorr };
    }
    if (!this.lagLocked) {
      return { lag: scanLag, corr: scanCorr };
    }

    return { lag: this.estimatedLagSamples, corr: bestCorr };
  }

  get recentReferencePeak(): number {
    let peak = 0;
    for (let i = 0; i < this.refHistory.length; i += 1) {
      const value = this.refHistory[i]!.rms;
      if (value > peak) peak = value;
    }
    return peak;
  }

  get referenceActive(): boolean {
    return this.recentReferencePeak >= this.opts.refActiveThreshold;
  }

  private computeGain(appRms: number, dtMs: number): number {
    const safeDt = Number.isFinite(dtMs) && dtMs > 0 ? Math.min(dtMs, 250) : 20;
    const refPeak = this.recentReferencePeak;
    const refActive = refPeak >= this.opts.refActiveThreshold;

    let targetGain = 1.0;

    if (refActive) {
      const doubleTalkThreshold = Math.max(
        this.opts.minDoubleTalkRms,
        refPeak * this.opts.doubleTalkRatio,
      );
      const echoCeiling = Math.max(
        this.opts.minEchoCeiling,
        refPeak * this.opts.echoReturnRatio,
      );

      if (appRms >= doubleTalkThreshold) {
        targetGain = 1.0;
      } else if (appRms <= echoCeiling) {
        targetGain = this.opts.suppressedGain;
      } else {
        // Smooth transition zone between expected echo ceiling and confident double-talk.
        const span = Math.max(0.0001, doubleTalkThreshold - echoCeiling);
        const ratio = Math.min(1, Math.max(0, (appRms - echoCeiling) / span));
        targetGain = this.opts.suppressedGain + ratio * (1.0 - this.opts.suppressedGain);
      }
    }

    return this.applySmoothedGain(targetGain, safeDt);
  }

  private applySmoothedGain(targetGain: number, dtMs: number): number {
    const tau = targetGain < this.currentGain ? this.opts.attackMs : this.opts.releaseMs;
    const coeff = tau <= 0 ? 1 : 1 - Math.exp(-dtMs / tau);
    this.currentGain += (targetGain - this.currentGain) * coeff;
    if (this.currentGain < 0.0005 && targetGain === 0) this.currentGain = 0;
    if (this.currentGain > 0.9995 && targetGain === 1) this.currentGain = 1;

    return this.currentGain;
  }

  /**
   * Processes one captured external-app PCM block with delay-tracking NLMS echo
   * subtraction when PCM reference history is available, followed by residual
   * suppression and smooth gain ramping.
   */
  processBlock(samples: Float32Array<ArrayBuffer>, sampleRate: number): Float32Array<ArrayBuffer> {
    const startGain = this.currentGain;
    const dtMs = sampleRate > 0 ? (samples.length / sampleRate) * 1000 : 20;
    const refActive = this.referenceActive;

    // Fast path: when Clanky is silent, pass full-bandwidth external audio unmodified.
    if (!refActive) {
      return this.applyRamp(samples, startGain, this.applySmoothedGain(1.0, dtMs));
    }

    // Attempt linear NLMS echo subtraction whenever enough reference PCM has been recorded.
    const minRefNeeded = Math.ceil((dtMs / 1000) * this.opts.aecSampleRate) + this.opts.nlmsTaps + 16;
    if (sampleRate > 0 && samples.length >= 16 && this.refSampleCount >= minRefNeeded) {
      const aecBlock = this.runNlmsBlock(samples, sampleRate);
      if (aecBlock.kind === "uncorrelated") {
        // Independent remote speech / audio that does not correlate with Clanky's reference:
        // pass through at unity gain even when quieter than Clanky so barge-in works naturally.
        return this.applyRamp(samples, startGain, this.applySmoothedGain(1.0, dtMs));
      }
      if (aecBlock.kind === "cancelled") {
        // Pass simultaneous remote speech at unity gain, otherwise suppress the post-AEC residual.
        const gain = aecBlock.linearDoubleTalk
          ? this.applySmoothedGain(1.0, dtMs)
          : this.computeGain(computeRms(aecBlock.cancelled), dtMs);
        return this.applyRamp(aecBlock.cancelled, startGain, gain);
      }
    }

    return this.applyRamp(samples, startGain, this.computeGain(computeRms(samples), dtMs));
  }

  private runNlmsBlock(
    samples: Float32Array<ArrayBuffer>,
    sampleRate: number,
  ):
    | { kind: "cancelled"; cancelled: Float32Array<ArrayBuffer>; linearDoubleTalk: boolean }
    | { kind: "uncorrelated" }
    | { kind: "echo_unconverged" } {
    const nearEnd = this.nearDownsampler.process(samples, sampleRate);
    const M = nearEnd.length;
    if (M < 16) return { kind: "echo_unconverged" };

    const { lag, corr } = this.estimateLag(nearEnd);
    const echoCorrThreshold = this.lagLocked ? 0.35 : 0.50;
    if (corr < echoCorrThreshold) {
      return { kind: "uncorrelated" };
    }

    const taps = this.opts.nlmsTaps;
    const weights = this.weights;
    const echoEst = new Float32Array(new ArrayBuffer(M * 4));
    const errBuf = new Float32Array(M);

    // First pass: predict echo with current adaptive filter weights to detect double-talk cleanly.
    let nearEnergy = 0;
    let errEnergy = 0;
    let echoEnergy = 0;
    let errRefDot = 0;
    let refLagEnergy = 0;
    for (let n = 0; n < M; n += 1) {
      const sampleAge = M - 1 - n;
      let y = 0;
      for (let k = 0; k < taps; k += 1) {
        const refSample = this.readRefDelayed(lag - NLMS_PRE_TAPS + k + sampleAge);
        y += weights[k]! * refSample;
      }
      const d = nearEnd[n]!;
      const e = d - y;
      echoEst[n] = y;
      errBuf[n] = e;
      nearEnergy += d * d;
      errEnergy += e * e;
      echoEnergy += y * y;
      const rLag = this.readRefDelayed(lag + sampleAge);
      errRefDot += e * rLag;
      refLagEnergy += rLag * rLag;
    }

    const nearRms = Math.sqrt(nearEnergy / M);
    const residualCorr = errEnergy > 1e-8 && refLagEnergy > 1e-8
      ? Math.abs(errRefDot) / Math.sqrt(errEnergy * refLagEnergy)
      : 0;
    const residualRms = Math.sqrt(errEnergy / M);
    const filterReducedEcho = echoEnergy > 1e-7 && errEnergy < nearEnergy * 0.85;
    // Detect double-talk: significant uncorrelated speech remains in residual while reference is active.
    const isDoubleTalk = (
      corr < 0.88
      && (
        (
          filterReducedEcho
          && residualRms >= LINEAR_BARGE_IN_MIN_RMS
          && residualRms >= nearRms * LINEAR_BARGE_IN_MIN_RESIDUAL_RATIO
          && residualCorr < LINEAR_BARGE_IN_MAX_RESIDUAL_CORR
        )
        || (corr < 0.52 && residualRms >= LINEAR_BARGE_IN_MIN_RMS * 1.4 && errEnergy > nearEnergy * 0.45)
      )
    );

    // Second pass: adapt NLMS weights only when NOT in double-talk.
    if (!isDoubleTalk && corr >= 0.28) {
      const mu = this.opts.nlmsStepSize;
      for (let n = 0; n < M; n += 1) {
        const sampleAge = M - 1 - n;
        let y = 0;
        let xNorm = NLMS_EPS;
        for (let k = 0; k < taps; k += 1) {
          const r = this.readRefDelayed(lag - NLMS_PRE_TAPS + k + sampleAge);
          y += weights[k]! * r;
          xNorm += r * r;
        }
        const e = nearEnd[n]! - y;
        const step = (mu * e) / xNorm;
        for (let k = 0; k < taps; k += 1) {
          const r = this.readRefDelayed(lag - NLMS_PRE_TAPS + k + sampleAge);
          weights[k] = Math.max(-4, Math.min(4, weights[k]! + step * r));
        }
        echoEst[n] = y;
        errBuf[n] = e;
      }
      // Recompute post-adaptation residual energy for clean cancellation measurement.
      errEnergy = 0;
      echoEnergy = 0;
      errRefDot = 0;
      for (let n = 0; n < M; n += 1) {
        const e = errBuf[n]!;
        const y = echoEst[n]!;
        errEnergy += e * e;
        echoEnergy += y * y;
        const rLag = this.readRefDelayed(lag + (M - 1 - n));
        errRefDot += e * rLag;
      }
    }

    // Only apply subtraction when the filter actually reduced energy (avoid adding noise if unconverged).
    if (errEnergy >= nearEnergy * 0.98) {
      return isDoubleTalk ? { kind: "uncorrelated" } : { kind: "echo_unconverged" };
    }

    // Subtract upsampled echo estimate from full-bandwidth input so remote speech keeps crisp bandwidth.
    const upsampledEcho = resampleLinear(echoEst, this.opts.aecSampleRate, sampleRate);
    const cancelled = new Float32Array(new ArrayBuffer(samples.length * 4));
    for (let i = 0; i < samples.length; i += 1) {
      const echoSample = i < upsampledEcho.length ? upsampledEcho[i]! : 0;
      cancelled[i] = Math.max(-1, Math.min(1, (samples[i] ?? 0) - echoSample));
    }

    const postResidualRms = Math.sqrt(errEnergy / M);
    const postResidualCorr = errEnergy > 1e-8 && refLagEnergy > 1e-8
      ? Math.abs(errRefDot) / Math.sqrt(errEnergy * refLagEnergy)
      : 0;
    const linearDoubleTalk =
      corr < 0.88
      && echoEnergy > 1e-7
      && postResidualRms >= LINEAR_BARGE_IN_MIN_RMS
      && postResidualRms >= nearRms * LINEAR_BARGE_IN_MIN_RESIDUAL_RATIO
      && postResidualCorr < LINEAR_BARGE_IN_MAX_RESIDUAL_CORR;

    return { kind: "cancelled", cancelled, linearDoubleTalk };
  }

  private applyRamp(
    samples: Float32Array<ArrayBuffer>,
    startGain: number,
    endGain: number,
  ): Float32Array<ArrayBuffer> {
    const output = new Float32Array(new ArrayBuffer(samples.length * 4));
    if (startGain === 0 && endGain === 0) return output;
    if (startGain === 1 && endGain === 1) {
      output.set(samples);
      return output;
    }
    const len = samples.length;
    const denom = Math.max(1, len - 1);
    for (let i = 0; i < len; i += 1) {
      const g = startGain + ((endGain - startGain) * i) / denom;
      output[i] = (samples[i] ?? 0) * g;
    }
    return output;
  }

  resetNearEnd(): void {
    this.nearDownsampler.reset();
    this.weights.fill(0);
    this.estimatedLagSamples = 0;
    this.lagLocked = false;
    this.currentGain = 1.0;
  }

  reset(): void {
    this.refHistory.length = 0;
    this.refWindowTotalMs = 0;
    this.refRing.fill(0);
    this.refWritePos = 0;
    this.refSampleCount = 0;
    this.refDownsampler.reset();
    this.resetNearEnd();
  }
}

const PCM_RING_WORKLET_CODE = `
class ClankyPcmRingProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capacity = 48000;
    this.buffer = new Float32Array(this.capacity);
    this.readIndex = 0;
    this.writeIndex = 0;
    this.available = 0;
    this.port.onmessage = (event) => {
      const msg = event.data;
      if (msg && msg.type === "clear") {
        this.readIndex = 0;
        this.writeIndex = 0;
        this.available = 0;
        return;
      }
      if (!(msg instanceof Float32Array)) return;
      const len = msg.length;
      if (len >= this.capacity) {
        const start = len - this.capacity;
        this.buffer.set(msg.subarray(start));
        this.readIndex = 0;
        this.writeIndex = 0;
        this.available = this.capacity;
        return;
      }
      // Drop oldest samples if buffer overflows to keep real-time latency bounded.
      const overflow = this.available + len - this.capacity;
      if (overflow > 0) {
        this.readIndex = (this.readIndex + overflow) % this.capacity;
        this.available -= overflow;
      }
      const firstPart = Math.min(len, this.capacity - this.writeIndex);
      this.buffer.set(msg.subarray(0, firstPart), this.writeIndex);
      if (firstPart < len) {
        this.buffer.set(msg.subarray(firstPart), 0);
      }
      this.writeIndex = (this.writeIndex + len) % this.capacity;
      this.available += len;
    };
  }
  process(_inputs, outputs) {
    const channel = outputs[0] && outputs[0][0];
    if (!channel) return true;
    const outLen = channel.length;
    if (this.available === 0) {
      channel.fill(0);
      return true;
    }
    const toRead = Math.min(outLen, this.available);
    for (let i = 0; i < toRead; i += 1) {
      channel[i] = this.buffer[this.readIndex];
      this.readIndex = (this.readIndex + 1) % this.capacity;
    }
    this.available -= toRead;
    for (let i = toRead; i < outLen; i += 1) {
      channel[i] = 0;
    }
    return true;
  }
}
registerProcessor("clanky-pcm-ring-processor", ClankyPcmRingProcessor);

class ClankyRefCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.chunkSize = 384;
    this.buffer = new Float32Array(this.chunkSize);
    this.offset = 0;
  }
  process(inputs) {
    const channels = inputs[0];
    if (!channels || channels.length === 0) return true;
    const primary = channels[0];
    if (!primary || primary.length === 0) return true;
    const channelCount = channels.length;
    const frameCount = primary.length;
    let i = 0;
    while (i < frameCount) {
      const copy = Math.min(frameCount - i, this.chunkSize - this.offset);
      if (channelCount === 1) {
        this.buffer.set(primary.subarray(i, i + copy), this.offset);
      } else {
        const inv = 1 / channelCount;
        for (let k = 0; k < copy; k += 1) {
          let sum = 0;
          for (let ch = 0; ch < channelCount; ch += 1) {
            sum += channels[ch][i + k] || 0;
          }
          this.buffer[this.offset + k] = sum * inv;
        }
      }
      this.offset += copy;
      i += copy;
      if (this.offset >= this.chunkSize) {
        const out = this.buffer;
        this.buffer = new Float32Array(this.chunkSize);
        this.offset = 0;
        this.port.postMessage(out, [out.buffer]);
      }
    }
    return true;
  }
}
registerProcessor("clanky-ref-capture-processor", ClankyRefCaptureProcessor);
`;

class StreamingBoxcarDownsampler {
  private readonly outputRate: number;
  private lastInputRate = 0;
  private leftoverSum = 0;
  private leftoverWeight = 0;

  constructor(outputRate: number) {
    this.outputRate = outputRate;
  }

  reset(): void {
    this.lastInputRate = 0;
    this.leftoverSum = 0;
    this.leftoverWeight = 0;
  }

  process(input: ArrayLike<number>, inputRate: number): Float32Array<ArrayBuffer> {
    const len = input.length;
    if (!len) return new Float32Array(new ArrayBuffer(0));
    if (inputRate <= this.outputRate || inputRate <= 0 || this.outputRate <= 0) {
      this.reset();
      const out = new Float32Array(new ArrayBuffer(len * 4));
      for (let i = 0; i < len; i += 1) out[i] = input[i] ?? 0;
      return out;
    }
    if (this.lastInputRate !== inputRate) {
      this.lastInputRate = inputRate;
      this.leftoverSum = 0;
      this.leftoverWeight = 0;
    }
    const ratio = inputRate / this.outputRate;
    const capacity = Math.max(0, Math.floor((this.leftoverWeight + len) / ratio) + 1);
    const scratch = new Float32Array(new ArrayBuffer(capacity * 4));
    let outCount = 0;
    let accSum = this.leftoverSum;
    let accWeight = this.leftoverWeight;
    for (let i = 0; i < len; i += 1) {
      const sample = input[i] ?? 0;
      let remaining = 1;
      while (accWeight + remaining >= ratio) {
        const take = ratio - accWeight;
        scratch[outCount] = (accSum + sample * take) / ratio;
        outCount += 1;
        remaining -= take;
        accSum = 0;
        accWeight = 0;
      }
      if (remaining > 1e-12) {
        accSum += sample * remaining;
        accWeight += remaining;
      }
    }
    this.leftoverSum = accSum;
    this.leftoverWeight = accWeight;
    if (outCount === capacity) return scratch;
    const exact = new Float32Array(new ArrayBuffer(outCount * 4));
    exact.set(scratch.subarray(0, outCount));
    return exact;
  }
}

function resampleLinear(
  input: Float32Array<ArrayBuffer>,
  inputRate: number,
  outputRate: number,
): Float32Array<ArrayBuffer> {
  if (!input.length || inputRate === outputRate || inputRate <= 0 || outputRate <= 0) return input;
  const ratio = inputRate / outputRate;
  const outLength = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(new ArrayBuffer(outLength * 4));
  for (let i = 0; i < outLength; i += 1) {
    const pos = i * ratio;
    const left = Math.floor(pos);
    const right = Math.min(input.length - 1, left + 1);
    const frac = pos - left;
    out[i] = (input[left] ?? 0) * (1 - frac) + (input[right] ?? 0) * frac;
  }
  return out;
}

/**
 * Mixes the physical mic and optional native system audio in a browser AudioContext
 * with shared mute and reference-aware echo suppression.
 */
export class LiveVoiceAudioMixer {
  private readonly context: AudioContext;
  private readonly masterGain: GainNode;
  private readonly destination: MediaStreamAudioDestinationNode;
  private readonly suppressor: AppAudioEchoSuppressor;
  private readonly onInputLevel?: (levels: LiveVoiceInputLevels) => void;
  private micSource?: MediaStreamAudioSourceNode;
  private micAnalyser?: AnalyserNode;
  private micScratch?: Float32Array<ArrayBuffer>;
  private workletNode?: AudioWorkletNode;
  private refCaptureNode?: AudioWorkletNode;
  private workletUrl?: string;
  private workletInitialized = false;
  private externalAudioEnabled = false;
  private scheduledNextTime = 0;
  private remoteReferenceStream?: MediaStream;
  private referenceSource?: MediaStreamAudioSourceNode;
  private referenceAnalyser?: AnalyserNode;
  private referenceSinkGain?: GainNode;
  private referenceScratch?: Float32Array<ArrayBuffer>;
  private refPcmActive = false;
  private lastNativeAppRms = 0;
  private lastNativeAppAt = 0;
  private lastEmittedLevels: LiveVoiceInputLevels = { mic: 0, app: 0, combined: 0 };
  private lastLevelEmitAt = 0;
  private monitorTimer?: ReturnType<typeof setInterval>;
  private muted = false;
  private disposed = false;

  constructor(options: {
    micStream?: MediaStream | null;
    onInputLevel?: (levels: LiveVoiceInputLevels) => void;
  } = {}) {
    const AudioCtx = window.AudioContext
      ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) throw new Error("Web Audio is unavailable in this browser.");
    this.context = new AudioCtx();
    this.masterGain = this.context.createGain();
    this.masterGain.gain.value = 1.0;
    this.destination = this.context.createMediaStreamDestination();
    this.masterGain.connect(this.destination);
    this.suppressor = new AppAudioEchoSuppressor();
    this.onInputLevel = options.onInputLevel;

    if (options.micStream) {
      this.attachMicrophoneStream(options.micStream);
    }

    // Keep AudioContext running even if created before/around user gesture.
    void this.context.resume().catch(() => {});
    this.startMonitorLoop();
  }

  get outputStream(): MediaStream {
    return this.destination.stream;
  }

  get outputTrack(): MediaStreamTrack | null {
    return this.destination.stream.getAudioTracks()[0] ?? null;
  }

  resume(): void {
    if (this.disposed) return;
    if (this.context.state !== "running") {
      void this.context.resume().catch(() => {});
    }
  }

  private attachMicrophoneStream(stream: MediaStream): void {
    if (!stream.getAudioTracks().length) return;
    this.micSource = this.context.createMediaStreamSource(stream);
    this.micAnalyser = this.context.createAnalyser();
    this.micAnalyser.fftSize = 1024;
    this.micScratch = new Float32Array(new ArrayBuffer(this.micAnalyser.fftSize * 4));
    this.micSource.connect(this.micAnalyser);
    this.micAnalyser.connect(this.masterGain);
  }

  /**
   * Lazily initializes the AudioWorklet and anti-echo reference capture when
   * external application audio is enabled, avoiding startup work on mic-only calls.
   */
  prepareExternalAudio(): void {
    if (this.disposed) return;
    const wasEnabled = this.externalAudioEnabled;
    this.externalAudioEnabled = true;
    this.initWorklet();
    if (!wasEnabled && this.remoteReferenceStream && !this.referenceSource) {
      this.connectReferenceNodes(this.remoteReferenceStream);
    }
  }

  /**
   * Connects Clanky's outgoing WebRTC remote audio stream as the anti-echo reference.
   */
  attachReferenceStream(remoteStream: MediaStream): void {
    if (this.disposed) return;
    this.remoteReferenceStream = remoteStream;
    this.disconnectReferenceNodes();
    if (!this.externalAudioEnabled) return;
    this.connectReferenceNodes(remoteStream);
  }

  private disconnectReferenceNodes(): void {
    if (this.refCaptureNode) this.refCaptureNode.port.onmessage = null;
    try { this.referenceSource?.disconnect(); } catch {}
    try { this.referenceAnalyser?.disconnect(); } catch {}
    try { this.refCaptureNode?.disconnect(); } catch {}
    try { this.referenceSinkGain?.disconnect(); } catch {}
    this.referenceSource = undefined;
    this.referenceAnalyser = undefined;
    this.refCaptureNode = undefined;
    this.referenceSinkGain = undefined;
    this.refPcmActive = false;
    this.suppressor.reset();
  }

  private connectReferenceNodes(remoteStream: MediaStream): void {
    if (!remoteStream.getAudioTracks().length) return;
    this.referenceSource = this.context.createMediaStreamSource(remoteStream);
    this.referenceAnalyser = this.context.createAnalyser();
    this.referenceAnalyser.fftSize = 1024;
    this.referenceScratch = new Float32Array(new ArrayBuffer(this.referenceAnalyser.fftSize * 4));
    // Connect through a zero-gain sink so WebKit/Chromium always pulls frames through the AnalyserNode.
    this.referenceSinkGain = this.context.createGain();
    this.referenceSinkGain.gain.value = 0;
    this.referenceSource.connect(this.referenceAnalyser);
    this.referenceAnalyser.connect(this.referenceSinkGain);
    this.referenceSinkGain.connect(this.context.destination);
    this.attachReferenceWorkletCapture();
  }

  private attachReferenceWorkletCapture(): void {
    if (this.disposed || !this.workletNode || !this.referenceSource || !this.referenceSinkGain || this.refCaptureNode) {
      return;
    }
    try {
      const captureNode = new AudioWorkletNode(this.context, "clanky-ref-capture-processor", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      });
      captureNode.port.onmessage = (event: MessageEvent) => {
        if (this.disposed || this.refCaptureNode !== captureNode || !(event.data instanceof Float32Array)) return;
        this.refPcmActive = true;
        this.suppressor.pushReferenceSamples(event.data, this.context.sampleRate);
      };
      this.referenceSource.connect(captureNode);
      captureNode.connect(this.referenceSinkGain);
      this.refCaptureNode = captureNode;
    } catch {
      // AnalyserNode path remains active if worklet capture fails.
    }
  }

  /**
   * Feeds one decoded native PCM chunk into the mixed
   * output after running delay-tracking NLMS echo cancellation + residual suppression.
   */
  pushExternalPcm(samples: Float32Array<ArrayBuffer>, sampleRate: number): void {
    if (this.disposed || !samples.length) return;
    this.prepareExternalAudio();
    if (this.context.state === "suspended") {
      void this.context.resume().catch(() => {});
    }
    const processed = this.suppressor.processBlock(samples, sampleRate);
    this.lastNativeAppRms = this.muted ? 0 : computeRms(processed);
    this.lastNativeAppAt = Date.now();
    if (this.muted) return;

    const resampled = resampleLinear(processed, sampleRate, this.context.sampleRate);
    if (this.workletNode) {
      this.workletNode.port.postMessage(resampled, [resampled.buffer]);
      return;
    }

    // Fallback scheduled buffer playback if AudioWorklet is still loading or unsupported.
    const buffer = this.context.createBuffer(1, resampled.length, this.context.sampleRate);
    buffer.copyToChannel(resampled, 0);
    const node = this.context.createBufferSource();
    node.buffer = buffer;
    node.connect(this.masterGain);
    const now = this.context.currentTime;
    const startAt = Math.max(now + 0.01, this.scheduledNextTime);
    if (startAt - now > 0.25) {
      this.scheduledNextTime = now + 0.02;
    }
    node.start(Math.max(now + 0.01, this.scheduledNextTime));
    this.scheduledNextTime = Math.max(now + 0.01, this.scheduledNextTime) + buffer.duration;
  }

  detachExternalAudio(): void {
    this.lastNativeAppRms = 0;
    this.lastNativeAppAt = 0;
    this.scheduledNextTime = 0;
    this.suppressor.resetNearEnd();
    this.workletNode?.port.postMessage({ type: "clear" });
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.disposed) return;
    if (muted) {
      this.lastNativeAppRms = 0;
      this.emitLevels({ mic: 0, app: 0, combined: 0 }, true);
    }
    const now = this.context.currentTime;
    this.masterGain.gain.setTargetAtTime(muted ? 0.0 : 1.0, now, 0.008);
    const track = this.outputTrack;
    if (track) track.enabled = !muted;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.remoteReferenceStream = undefined;
    clearInterval(this.monitorTimer);
    this.monitorTimer = undefined;
    this.detachExternalAudio();
    try { this.micSource?.disconnect(); } catch {}
    try { this.micAnalyser?.disconnect(); } catch {}
    try { this.referenceSource?.disconnect(); } catch {}
    try { this.referenceAnalyser?.disconnect(); } catch {}
    try { this.refCaptureNode?.disconnect(); } catch {}
    try { this.referenceSinkGain?.disconnect(); } catch {}
    try { this.workletNode?.disconnect(); } catch {}
    try { this.masterGain.disconnect(); } catch {}
    if (this.workletUrl) {
      try { URL.revokeObjectURL(this.workletUrl); } catch {}
      this.workletUrl = undefined;
    }
    this.destination.stream.getTracks().forEach((track) => track.stop());
    try { await this.context.close(); } catch {}
  }

  private initWorklet(): void {
    if (this.workletInitialized || this.disposed) return;
    this.workletInitialized = true;
    if (!this.context.audioWorklet || typeof Blob === "undefined" || typeof URL === "undefined") {
      return;
    }
    try {
      const blob = new Blob([PCM_RING_WORKLET_CODE], { type: "application/javascript" });
      const url = URL.createObjectURL(blob);
      this.workletUrl = url;
      void this.context.audioWorklet.addModule(url).then(() => {
        if (this.disposed) return;
        const node = new AudioWorkletNode(this.context, "clanky-pcm-ring-processor", {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [1],
        });
        node.connect(this.masterGain);
        this.workletNode = node;
        this.attachReferenceWorkletCapture();
      }).catch(() => {
        // Fallback scheduled AudioBufferSourceNode path stays active automatically.
      });
    } catch {
      // Fallback scheduled AudioBufferSourceNode path stays active automatically.
    }
  }

  private emitLevels(levels: LiveVoiceInputLevels, force = false): void {
    if (!this.onInputLevel) {
      this.lastEmittedLevels = levels;
      return;
    }
    const now = Date.now();
    if (!force && now - this.lastLevelEmitAt < 80) return;
    const prev = this.lastEmittedLevels;
    const changed = force
      || Math.abs(levels.mic - prev.mic) >= 0.03
      || Math.abs(levels.app - prev.app) >= 0.03
      || Math.abs(levels.combined - prev.combined) >= 0.03
      || (levels.combined === 0 && prev.combined !== 0);
    if (!changed) return;
    this.lastEmittedLevels = levels;
    this.lastLevelEmitAt = now;
    try { this.onInputLevel(levels); } catch {}
  }

  private startMonitorLoop(): void {
    const INTERVAL_MS = 20;
    this.monitorTimer = setInterval(() => {
      if (this.disposed) return;
      if (this.referenceAnalyser && this.referenceScratch && !this.refPcmActive) {
        this.referenceAnalyser.getFloatTimeDomainData(this.referenceScratch);
        this.suppressor.pushReferenceSamples(this.referenceScratch, this.context.sampleRate);
      }
      let externalRms = 0;
      if (this.lastNativeAppAt > 0 && Date.now() - this.lastNativeAppAt < 250) {
        externalRms = this.lastNativeAppRms;
      }

      if (this.muted) {
        this.emitLevels({ mic: 0, app: 0, combined: 0 });
        return;
      }
      let micRms = 0;
      if (this.micAnalyser && this.micScratch) {
        this.micAnalyser.getFloatTimeDomainData(this.micScratch);
        micRms = computeRms(this.micScratch);
      }
      const mic = normalizeMeterLevel(micRms);
      const app = normalizeMeterLevel(externalRms);
      this.emitLevels({ mic, app, combined: Math.max(mic, app) });
    }, INTERVAL_MS);
  }
}
