/**
 * Isolated synthesis worker invoked via `clanky _local-tts-worker`.
 *
 * Loads the on-demand cached ONNX Runtime native binding via `process.dlopen`
 * and the cached Emscripten eSpeak NG phonemizer so the same code runs cleanly
 * both in local Bun development and in Bun 1.5 AOT compiled standalone binaries.
 */

import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  LocalSpeechIpaRule,
  LocalSpeechPhonemeMode,
  LocalSpeechWorkerPayload,
} from "./local-tts-phonemizer";

interface NativeOrtTensor {
  readonly type: string;
  readonly data: Float32Array | BigInt64Array;
  readonly dims: readonly number[];
  readonly location: string;
}

interface NativeOrtSession {
  loadModel(modelPath: string, options: Record<string, unknown>): void;
  run(
    feeds: Record<string, NativeOrtTensor>,
    fetches: Record<string, null>,
    options: Record<string, unknown>,
  ): Record<string, { data?: unknown } | undefined>;
  dispose(): void;
}

interface NativeOrtBinding {
  initOrtOnce(logLevel: number, tensorConstructor: unknown): void;
  InferenceSession: new () => NativeOrtSession;
}

interface EspeakWorkerInstance {
  set_voice(voice: string): void;
  synthesize_ipa(text: string): { ipa?: string };
}

interface EspeakEmscriptenModule {
  eSpeakNGWorker: new () => EspeakWorkerInstance;
}

type EspeakFactory = (options: {
  locateFile: (file: string) => string;
}) => Promise<EspeakEmscriptenModule>;

class SimpleOrtTensor implements NativeOrtTensor {
  readonly type: string;
  readonly data: Float32Array | BigInt64Array;
  readonly dims: readonly number[];
  readonly location = "cpu";

  constructor(type: string, data: Float32Array | BigInt64Array, dims: readonly number[]) {
    this.type = type;
    this.data = data;
    this.dims = dims;
  }
}

function loadNativeOrtBinding(bindingPath: string): NativeOrtBinding {
  const nativeModule: { exports: unknown } = { exports: {} };
  process.dlopen(nativeModule as unknown as NodeModule, bindingPath);
  const exportsRecord = nativeModule.exports as Partial<NativeOrtBinding>;
  if (
    typeof exportsRecord.initOrtOnce !== "function"
    || typeof exportsRecord.InferenceSession !== "function"
  ) {
    throw new Error("ONNX Runtime native binding is missing required exports.");
  }
  return exportsRecord as NativeOrtBinding;
}

async function loadEspeakWorker(espeakDirectory: string): Promise<EspeakWorkerInstance> {
  const scriptPath = join(espeakDirectory, "espeak-ng.js");
  const scriptUrl = pathToFileURL(scriptPath).href;
  const rawSource = readFileSync(scriptPath, "utf8");
  const wrappedSource = rawSource
    .replace(/export\s+default\s+([A-Za-z0-9_$]+)\s*;?\s*$/, "return $1;")
    .replace(/import\.meta\.url/g, JSON.stringify(scriptUrl));
  const localRequire = createRequire(scriptPath);
  const evaluate = new Function(
    "require",
    "__dirname",
    "__filename",
    "process",
    "Buffer",
    "URL",
    wrappedSource,
  ) as (
    req: NodeRequire,
    dirname: string,
    filename: string,
    proc: NodeJS.Process,
    buf: typeof Buffer,
    urlCtor: typeof URL,
  ) => EspeakFactory;
  const createModule = evaluate(
    localRequire,
    espeakDirectory,
    scriptPath,
    process,
    Buffer,
    URL,
  );
  const emscriptenModule = await createModule({
    locateFile: (file: string) => join(espeakDirectory, file),
  });
  return new emscriptenModule.eSpeakNGWorker();
}

function compileRules(
  ipaRules: Record<LocalSpeechPhonemeMode, LocalSpeechIpaRule[]>,
): Record<LocalSpeechPhonemeMode, Array<[RegExp, string]>> {
  return {
    en: ipaRules.en.map((rule) => [new RegExp(rule.pattern, "g"), rule.replacement]),
    es: ipaRules.es.map((rule) => [new RegExp(rule.pattern, "g"), rule.replacement]),
    en_in_es: ipaRules.en_in_es.map((rule) => [new RegExp(rule.pattern, "g"), rule.replacement]),
  };
}

const ESPEAK_LANGUAGE_SWITCH_PATTERN = /\([a-z]{2,3}(?:-[a-z0-9]+)*\)/g;

function applyIpaRules(rawIpa: string, rules: Array<[RegExp, string]>): string {
  let out = rawIpa
    .replace(ESPEAK_LANGUAGE_SWITCH_PATTERN, " ")
    .replace(/_/g, "")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  for (const [regex, replacement] of rules) {
    out = out.replace(regex, replacement);
  }
  return out;
}

function stripTrailingWordStress(ipa: string): string {
  const parts = ipa.split(" ");
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i];
    if (part && part.length > 0) {
      parts[i] = part.replace(/ˈ/g, "");
      break;
    }
  }
  return parts.join(" ");
}

function tokenizePhonemes(phonemes: string, vocab: Record<string, number>): number[] {
  const tokens: number[] = [];
  for (const ch of phonemes) {
    const id = vocab[ch];
    if (id !== undefined) {
      tokens.push(id);
    }
  }
  return tokens;
}

function splitPhonemeSegments(
  phonemes: string,
  vocab: Record<string, number>,
  maxTokens: number,
): number[][] {
  const trimmed = phonemes.replace(/\s+/g, " ").trim();
  if (!trimmed) {
    return [];
  }
  const fullTokens = tokenizePhonemes(trimmed, vocab);
  if (fullTokens.length <= maxTokens) {
    return [fullTokens];
  }

  const segments: number[][] = [];
  const words = trimmed.split(" ");
  let current: number[] = [];
  const spaceId = vocab[" "] ?? 16;

  for (const word of words) {
    const wordTokens = tokenizePhonemes(word, vocab);
    if (wordTokens.length === 0) {
      continue;
    }
    if (wordTokens.length > maxTokens) {
      if (current.length > 0) {
        segments.push(current);
        current = [];
      }
      for (let offset = 0; offset < wordTokens.length; offset += maxTokens) {
        segments.push(wordTokens.slice(offset, offset + maxTokens));
      }
      continue;
    }
    const separatorLength = current.length > 0 ? 1 : 0;
    if (current.length + separatorLength + wordTokens.length > maxTokens) {
      segments.push(current);
      current = [...wordTokens];
    } else {
      if (separatorLength > 0) {
        current.push(spaceId);
      }
      current.push(...wordTokens);
    }
  }
  if (current.length > 0) {
    segments.push(current);
  }
  return segments;
}

function encodeWav16BitMono(samples: Float32Array, sampleRate: number): Uint8Array {
  const numSamples = samples.length;
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);
  const writeAscii = (offset: number, value: string): void => {
    for (let i = 0; i < value.length; i++) {
      view.setUint8(offset + i, value.charCodeAt(i));
    }
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + numSamples * 2, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, numSamples * 2, true);
  for (let i = 0; i < numSamples; i++) {
    const sample = samples[i] ?? 0;
    const clamped = Math.max(-1, Math.min(1, sample));
    view.setInt16(44 + i * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }
  return new Uint8Array(buffer);
}

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function runLocalTtsWorkerCli(): Promise<number> {
  try {
    const rawPayload = await readStdinText();
    const payload = JSON.parse(rawPayload) as LocalSpeechWorkerPayload;
    const compiledRules = compileRules(payload.ipaRules);

    const espeak = await loadEspeakWorker(payload.espeakDirectory);
    let activeVoice = "";
    const setVoice = (voice: string): void => {
      if (activeVoice !== voice) {
        espeak.set_voice(voice);
        activeVoice = voice;
      }
    };

    const tokenSegments: number[][] = [];
    for (const chunk of payload.chunks) {
      const runPhonemes: string[] = [];
      for (const run of chunk.runs) {
        if (run.literalIpa) {
          runPhonemes.push(run.literalIpa);
          continue;
        }
        if (!run.text) {
          continue;
        }
        setVoice(run.voice);
        const raw = espeak.synthesize_ipa(run.text).ipa ?? "";
        let mapped = applyIpaRules(raw, compiledRules[run.mode]);
        if (run.stripTrailingWordStress) {
          mapped = stripTrailingWordStress(mapped);
        }
        if (mapped) {
          runPhonemes.push(mapped);
        }
      }
      const joined = runPhonemes.join(" ").replace(/\s+([.,!?;:…])/g, "$1").trim();
      const segments = splitPhonemeSegments(joined, payload.vocab, payload.maxChunkTokens);
      for (const segment of segments) {
        if (segment.length > 0) {
          tokenSegments.push(segment);
        }
      }
    }

    if (tokenSegments.length === 0) {
      throw new Error("No pronounceable phonemes were produced for the input text.");
    }

    const voiceBytes = await readFile(payload.voicePath);
    const voiceData = new Float32Array(
      voiceBytes.buffer,
      voiceBytes.byteOffset,
      Math.floor(voiceBytes.byteLength / 4),
    );

    const ortBinding = loadNativeOrtBinding(payload.ortBindingPath);
    ortBinding.initOrtOnce(3, SimpleOrtTensor);
    const session = new ortBinding.InferenceSession();
    try {
      session.loadModel(payload.modelPath, { executionProviders: ["cpu"] });

      const silenceSamples = Math.max(
        0,
        Math.round((payload.sampleRate * payload.interChunkSilenceMs) / 1000),
      );
      const waveforms: Float32Array[] = [];
      let totalSamples = 0;

      for (let i = 0; i < tokenSegments.length; i++) {
        const tokens = tokenSegments[i]!;
        const inputIds = BigInt64Array.from([0n, ...tokens.map((id) => BigInt(id)), 0n]);
        const rowIndex = Math.min(Math.max(tokens.length - 1, 0), payload.maxStyleRow);
        const style = voiceData.slice(rowIndex * 256, (rowIndex + 1) * 256);
        const output = session.run(
          {
            input_ids: new SimpleOrtTensor("int64", inputIds, [1, inputIds.length]),
            style: new SimpleOrtTensor("float32", style, [1, 256]),
            speed: new SimpleOrtTensor("float32", new Float32Array([1.0]), [1]),
          },
          { waveform: null },
          {},
        );
        const waveform = output["waveform"]?.data;
        if (!(waveform instanceof Float32Array) || waveform.length === 0) {
          throw new Error("ONNX runtime returned an empty waveform.");
        }
        waveforms.push(waveform);
        totalSamples += waveform.length;
        if (i < tokenSegments.length - 1 && silenceSamples > 0) {
          totalSamples += silenceSamples;
        }
      }

      const combined = new Float32Array(totalSamples);
      let offset = 0;
      for (let i = 0; i < waveforms.length; i++) {
        const segment = waveforms[i]!;
        combined.set(segment, offset);
        offset += segment.length;
        if (i < waveforms.length - 1 && silenceSamples > 0) {
          offset += silenceSamples;
        }
      }

      const wavBytes = encodeWav16BitMono(combined, payload.sampleRate);
      await writeFile(payload.outputPath, wavBytes, { mode: 0o600 });
      return 0;
    } finally {
      session.dispose();
    }
  } catch (error) {
    process.stderr.write(`${String(error instanceof Error ? error.stack ?? error.message : error)}\n`);
    return 1;
  }
}
