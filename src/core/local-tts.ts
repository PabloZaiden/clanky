/**
 * Local Kokoro-82M (English) and Canora Spanish (Argentine Spanish) speech
 * synthesis service executed in an isolated Bun worker subprocess.
 */

import { createLogger } from "@pablozaiden/webapp/server";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { VOICE_MAX_TEXT_CHARS } from "@/shared";
import { getDataDir } from "../persistence/database";
import { DomainError } from "../domain/domain-error";
import { VOICE_MAX_AUDIO_BYTES } from "./voice-provider";
import {
  localSpeechAssetManager,
  readLocalSpeechStderr,
  type LocalSpeechRuntimeFiles,
  type LocalSpeechStatus,
  type LocalSpeechVoiceFiles,
} from "./local-tts-assets";
import {
  buildLocalSpeechPayload,
  detectLocalSpeechLanguage,
  type LocalSpeechWorkerPayload,
} from "./local-tts-phonemizer";

const log = createLogger("core:local-tts");
const LOCAL_SPEECH_SYNTHESIS_TIMEOUT_MS = 300_000;
const WAV_HEADER_LENGTH = 12;

export interface LocalSpeechResult {
  audio: ArrayBuffer;
  contentType: "audio/wav";
}

export interface LocalSpeechService {
  getStatus(): Promise<LocalSpeechStatus>;
  synthesizeSpeech(text: string, signal?: AbortSignal): Promise<LocalSpeechResult>;
}

export class LocalSpeechSynthesisGate {
  private occupied = false;

  acquire(signal?: AbortSignal): () => void {
    if (signal?.aborted) {
      throw createAbortError();
    }
    if (this.occupied) {
      throw new DomainError(
        "voice_local_speech_busy",
        "Local speech capacity is currently in use.",
      );
    }

    this.occupied = true;
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.occupied = false;
    };
  }
}

const localSpeechSynthesisGate = new LocalSpeechSynthesisGate();

function createAbortError(): DOMException {
  return new DOMException("Local speech synthesis was aborted.", "AbortError");
}

function isWavAudio(audio: ArrayBuffer): boolean {
  if (audio.byteLength < WAV_HEADER_LENGTH) {
    return false;
  }
  const header = new Uint8Array(audio, 0, WAV_HEADER_LENGTH);
  const ascii = (offset: number, length: number): string => (
    String.fromCharCode(...header.subarray(offset, offset + length))
  );
  return ascii(0, 4) === "RIFF" && ascii(8, 4) === "WAVE";
}

function resolveLocalSpeechWorkerCommand(): string[] {
  const isCompiledBinary = Bun.main.startsWith("/$bunfs/") || Bun.main === process.execPath;
  if (isCompiledBinary) {
    return [process.execPath, "_local-tts-worker"];
  }
  return [process.execPath, resolve(import.meta.dir, "../index.ts"), "_local-tts-worker"];
}

async function runLocalSpeechWorker(
  runtime: LocalSpeechRuntimeFiles,
  payload: LocalSpeechWorkerPayload,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    throw createAbortError();
  }

  let child: Bun.Subprocess;
  try {
    child = Bun.spawn(resolveLocalSpeechWorkerCommand(), {
      cwd: runtime.directory,
      stdin: "pipe",
      stdout: "ignore",
      stderr: "pipe",
    });
  } catch (error) {
    throw new DomainError(
      "voice_local_speech_synthesis_failed",
      "Local speech synthesis could not start.",
      { cause: error },
    );
  }

  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, LOCAL_SPEECH_SYNTHESIS_TIMEOUT_MS);
  const abort = (): void => child.kill();
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) {
    abort();
  }

  const stderrStream = child.stderr;
  if (!(stderrStream instanceof ReadableStream)) {
    child.kill();
    await child.exited;
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
    throw new DomainError(
      "voice_local_speech_synthesis_failed",
      "Local speech diagnostics are unavailable.",
    );
  }
  const stderrPromise = readLocalSpeechStderr(stderrStream);

  try {
    const stdin = child.stdin;
    if (!stdin || typeof stdin === "number") {
      throw new Error("Local speech worker stdin is unavailable.");
    }
    stdin.write(JSON.stringify(payload));
    stdin.end();

    const exitCode = await child.exited;
    const stderrText = await stderrPromise;
    if (signal?.aborted) {
      throw createAbortError();
    }
    if (timedOut) {
      throw new DomainError(
        "voice_local_speech_timeout",
        "Local speech synthesis timed out.",
      );
    }
    if (exitCode !== 0) {
      log.error("Local speech synthesis worker failed", {
        exitCode,
        stderr: stderrText.slice(0, 1_000),
      });
      throw new DomainError(
        "voice_local_speech_synthesis_failed",
        "Local speech synthesis failed.",
      );
    }
  } catch (error) {
    child.kill();
    await child.exited;
    await stderrPromise.catch((stderrError: unknown) => {
      log.warn("Failed to read local speech worker diagnostics", {
        error: String(stderrError),
      });
    });
    if (signal?.aborted) {
      throw createAbortError();
    }
    if (timedOut) {
      throw new DomainError(
        "voice_local_speech_timeout",
        "Local speech synthesis timed out.",
        { cause: error },
      );
    }
    if (error instanceof DomainError) {
      throw error;
    }
    throw new DomainError(
      "voice_local_speech_synthesis_failed",
      "Local speech synthesis failed.",
      { cause: error },
    );
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
  }
}

async function removeTemporaryDirectory(directory: string): Promise<void> {
  try {
    await rm(directory, { recursive: true, force: true });
  } catch (error) {
    log.warn("Failed to clean a temporary local speech audio file", {
      error: String(error),
    });
  }
}

class LocalTtsProvider implements LocalSpeechService {
  getStatus(): Promise<LocalSpeechStatus> {
    return localSpeechAssetManager.getStatus();
  }

  async synthesizeSpeech(
    text: string,
    signal?: AbortSignal,
  ): Promise<LocalSpeechResult> {
    if (!text.trim() || text.length > VOICE_MAX_TEXT_CHARS) {
      throw new DomainError(
        "voice_text_too_large",
        "The text for speech is empty or too long.",
      );
    }
    if (signal?.aborted) {
      throw createAbortError();
    }

    const language = detectLocalSpeechLanguage(text);
    const assetController = new AbortController();
    const abortAssetWaiters = (): void => {
      assetController.abort(signal?.reason);
    };
    signal?.addEventListener("abort", abortAssetWaiters, { once: true });
    if (signal?.aborted) {
      abortAssetWaiters();
    }

    let assetPromises:
      | [Promise<LocalSpeechRuntimeFiles>, Promise<LocalSpeechVoiceFiles>]
      | undefined;
    let runtime: LocalSpeechRuntimeFiles;
    let voice: LocalSpeechVoiceFiles;
    try {
      assetPromises = [
        localSpeechAssetManager.ensureRuntime(assetController.signal),
        localSpeechAssetManager.ensureVoice(language, assetController.signal),
      ];
      [runtime, voice] = await Promise.all(assetPromises);
    } catch (error) {
      assetController.abort();
      if (assetPromises) {
        await Promise.allSettled(assetPromises);
      }
      if (signal?.aborted) {
        throw createAbortError();
      }
      throw error;
    } finally {
      signal?.removeEventListener("abort", abortAssetWaiters);
    }
    if (signal?.aborted) {
      throw createAbortError();
    }

    const temporaryRoot = join(getDataDir(), "local-tts-tmp");
    await mkdir(temporaryRoot, { recursive: true, mode: 0o700 });
    const temporaryDirectory = await mkdtemp(join(temporaryRoot, "speech-"));
    const outputPath = join(temporaryDirectory, "speech.wav");
    try {
      const payload = buildLocalSpeechPayload(text, language, {
        ortBindingPath: runtime.ortBindingPath,
        espeakDirectory: runtime.espeakDirectory,
        modelPath: voice.modelPath,
        voicePath: voice.voicePath,
        outputPath,
      });
      if (payload.chunks.length === 0) {
        throw new DomainError(
          "voice_local_speech_invalid_audio",
          "Local speech received no pronounceable text.",
        );
      }

      const releaseSynthesis = localSpeechSynthesisGate.acquire(signal);
      try {
        await runLocalSpeechWorker(runtime, payload, signal);
      } finally {
        releaseSynthesis();
      }

      const output = Bun.file(outputPath);
      if (!await output.exists() || output.size === 0) {
        throw new DomainError(
          "voice_local_speech_invalid_audio",
          "Local speech did not produce an audio file.",
        );
      }
      if (output.size > VOICE_MAX_AUDIO_BYTES) {
        throw new DomainError(
          "voice_local_speech_audio_too_large",
          "The generated audio exceeds the 20 MB limit.",
        );
      }
      const audio = await output.arrayBuffer();
      if (!isWavAudio(audio)) {
        throw new DomainError(
          "voice_local_speech_invalid_audio",
          "Local speech returned invalid audio.",
        );
      }
      return { audio, contentType: "audio/wav" };
    } finally {
      await removeTemporaryDirectory(temporaryDirectory);
    }
  }
}

export const localTtsProvider = new LocalTtsProvider();
