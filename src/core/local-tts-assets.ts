/**
 * Downloads and caches the local Kokoro / Canora ONNX TTS runtime and pinned
 * English (af_heart) and Argentine Spanish (mateo) voice models on demand.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  open,
  rename,
  rm,
  stat,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { createLogger } from "@pablozaiden/webapp/server";
import type { VoiceLanguageHint } from "@/shared";
import { getDataDir } from "../persistence/database";
import { DomainError } from "../domain/domain-error";

const log = createLogger("core:local-tts-assets");
const LOCAL_TTS_DATA_DIRECTORY = "local-tts";
const RUNTIME_VERSION = "ort-1.23.2-espeak-0.3.5-v2";
const KOKORO_EN_REVISION = "1939ad2a8e416c0acfeecc08a694d14ef25f2231";
const CANORA_ES_REVISION = "37d88fb270e7501cf2796ee78306d06afbf67877";
const LOCAL_TTS_DOWNLOAD_TIMEOUT_MS = 600_000;
const LOCAL_TTS_EXTRACT_TIMEOUT_MS = 120_000;

export interface LocalSpeechStatus {
  available: boolean;
}

export interface LocalSpeechVoiceFiles {
  language: VoiceLanguageHint;
  modelPath: string;
  voicePath: string;
}

export interface LocalSpeechRuntimeFiles {
  directory: string;
  ortBindingPath: string;
  espeakDirectory: string;
}

export interface LocalSpeechFileAsset {
  url: string;
  size: number;
  sha256: string;
}

interface LocalSpeechVoiceFileAsset extends LocalSpeechFileAsset {
  fileName: string;
}

interface LocalSpeechVoiceDefinition {
  directory: string;
  model: LocalSpeechVoiceFileAsset;
  voice: LocalSpeechVoiceFileAsset;
}

interface SupportedRuntimePlatform {
  platform: "linux" | "darwin";
  arch: "x64" | "arm64";
  sharedLibraryName: string;
}

interface PendingOperation<T> {
  promise: Promise<T>;
  controller: AbortController;
  waiters: number;
  settled: boolean;
}

const RUNTIME_ASSETS = {
  onnxruntimeNode: {
    fileName: "onnxruntime-node-1.23.2.tgz",
    url: "https://registry.npmjs.org/onnxruntime-node/-/onnxruntime-node-1.23.2.tgz",
    size: 97_134_627,
    sha256: "fe70e8de46560c57c2dfb7170770da32dbb21684504a5c904346c44a56e154f2",
  },
  espeakNg: {
    fileName: "espeak-ng-emscripten-0.3.5.tgz",
    url: "https://registry.npmjs.org/@echogarden/espeak-ng-emscripten/-/espeak-ng-emscripten-0.3.5.tgz",
    size: 12_528_264,
    sha256: "6b0bac048e123de9a690e3fe79346ed377c18797e9b09c3e0d8761a3ac00abe6",
  },
} as const;

const supportedPlatforms: Record<string, SupportedRuntimePlatform> = {
  "linux:x64": {
    platform: "linux",
    arch: "x64",
    sharedLibraryName: "libonnxruntime.so.1",
  },
  "linux:arm64": {
    platform: "linux",
    arch: "arm64",
    sharedLibraryName: "libonnxruntime.so.1",
  },
  "darwin:x64": {
    platform: "darwin",
    arch: "x64",
    sharedLibraryName: "libonnxruntime.1.23.2.dylib",
  },
  "darwin:arm64": {
    platform: "darwin",
    arch: "arm64",
    sharedLibraryName: "libonnxruntime.1.23.2.dylib",
  },
};

const voiceDefinitions: Record<VoiceLanguageHint, LocalSpeechVoiceDefinition> = {
  es: {
    directory: "canora-spanish-mateo",
    model: {
      fileName: "model.onnx",
      url: `https://huggingface.co/empiriolabsai/canora-spanish/resolve/${CANORA_ES_REVISION}/onnx/model.onnx`,
      size: 325_500_111,
      sha256: "f62e71621506deef291a2a695167c2141ea5af2e4b6245099a9a749929209704",
    },
    voice: {
      fileName: "mateo.bin",
      url: `https://huggingface.co/empiriolabsai/canora-spanish/resolve/${CANORA_ES_REVISION}/voices/mateo.bin`,
      size: 522_240,
      sha256: "1625ba8e117e9d51017f20c9918918ad27dfcd1cbfafcbad9338d90966e2e295",
    },
  },
  en: {
    directory: "kokoro-82m-af-heart",
    model: {
      fileName: "model.onnx",
      url: `https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/${KOKORO_EN_REVISION}/onnx/model.onnx`,
      size: 325_532_232,
      sha256: "8fbea51ea711f2af382e88c833d9e288c6dc82ce5e98421ea61c058ce21a34cb",
    },
    voice: {
      fileName: "af_heart.bin",
      url: `https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/${KOKORO_EN_REVISION}/voices/af_heart.bin`,
      size: 522_240,
      sha256: "d583ccff3cdca2f7fae535cb998ac07e9fcb90f09737b9a41fa2734ec44a8f0b",
    },
  },
};

const pendingOperations = new Map<string, PendingOperation<unknown>>();

function createAbortError(): DOMException {
  return new DOMException("The local speech request was aborted.", "AbortError");
}

function hasErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error
    && "code" in error
    && (error as NodeJS.ErrnoException).code === code;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return false;
    }
    throw error;
  }
}

async function regularFileHasSize(path: string, expectedSize: number): Promise<boolean> {
  try {
    const fileStats = await stat(path);
    return fileStats.isFile() && fileStats.size === expectedSize;
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return false;
    }
    throw error;
  }
}

function getSupportedPlatform(): SupportedRuntimePlatform | null {
  return supportedPlatforms[`${process.platform}:${process.arch}`] ?? null;
}

function expectedVoiceMarker(definition: LocalSpeechVoiceDefinition): string {
  return JSON.stringify({
    version: 1,
    modelSha256: definition.model.sha256,
    voiceSha256: definition.voice.sha256,
  });
}

function expectedRuntimeMarker(platform: SupportedRuntimePlatform): string {
  return JSON.stringify({
    version: RUNTIME_VERSION,
    platform: `${platform.platform}-${platform.arch}`,
    onnxruntimeNodeSha256: RUNTIME_ASSETS.onnxruntimeNode.sha256,
    espeakNgSha256: RUNTIME_ASSETS.espeakNg.sha256,
  });
}

function runtimeFilesFor(
  directory: string,
  platform: SupportedRuntimePlatform,
): LocalSpeechRuntimeFiles {
  return {
    directory,
    ortBindingPath: join(
      directory,
      "onnxruntime",
      "bin",
      "napi-v6",
      platform.platform,
      platform.arch,
      "onnxruntime_binding.node",
    ),
    espeakDirectory: join(directory, "espeak-ng"),
  };
}

async function isVoiceInstalled(
  directory: string,
  definition: LocalSpeechVoiceDefinition,
): Promise<boolean> {
  const modelPath = join(directory, definition.model.fileName);
  const voicePath = join(directory, definition.voice.fileName);
  const markerPath = join(directory, ".complete");
  const marker = expectedVoiceMarker(definition);
  if (
    !await regularFileHasSize(modelPath, definition.model.size)
    || !await regularFileHasSize(voicePath, definition.voice.size)
    || !await regularFileHasSize(markerPath, marker.length)
  ) {
    return false;
  }
  return await Bun.file(markerPath).text() === marker;
}

async function isRuntimeInstalled(
  directory: string,
  platform: SupportedRuntimePlatform,
): Promise<boolean> {
  const files = runtimeFilesFor(directory, platform);
  const sharedLibPath = join(dirname(files.ortBindingPath), platform.sharedLibraryName);
  const espeakScriptPath = join(files.espeakDirectory, "espeak-ng.js");
  const espeakDataPath = join(files.espeakDirectory, "espeak-ng.data");
  const markerPath = join(directory, ".complete");
  const marker = expectedRuntimeMarker(platform);
  if (
    !await regularFileHasSize(markerPath, marker.length)
    || !await pathExists(files.ortBindingPath)
    || !await pathExists(sharedLibPath)
    || !await pathExists(espeakScriptPath)
    || !await pathExists(espeakDataPath)
  ) {
    return false;
  }
  return await Bun.file(markerPath).text() === marker;
}

async function writeAll(file: FileHandle, chunk: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const result = await file.write(chunk, offset, chunk.byteLength - offset, null);
    if (result.bytesWritten === 0) {
      throw new Error("The local speech asset file write made no progress.");
    }
    offset += result.bytesWritten;
  }
}

async function removeTemporaryPath(path: string): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true });
  } catch (error) {
    log.warn("Failed to clean a temporary local speech asset", { error: String(error) });
  }
}

export async function downloadVerifiedAsset(
  asset: LocalSpeechFileAsset,
  destination: string,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    throw createAbortError();
  }
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });

  const temporaryPath = `${destination}.${randomUUID()}.tmp`;
  const controller = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, LOCAL_TTS_DOWNLOAD_TIMEOUT_MS);
  const abort = (): void => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) {
    controller.abort();
  }

  let file: FileHandle | null = null;
  let committed = false;
  try {
    const response = await fetch(asset.url, { signal: controller.signal });
    if (!response.ok) {
      throw new DomainError(
        "voice_local_speech_download_failed",
        "A local speech runtime or voice file could not be downloaded.",
      );
    }
    if (!response.body) {
      throw new DomainError(
        "voice_local_speech_download_failed",
        "A local speech download returned an empty response.",
      );
    }
    const contentLength = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > 0 && contentLength !== asset.size) {
      throw new DomainError(
        "voice_local_speech_download_failed",
        "A local speech download had an unexpected size.",
      );
    }

    file = await open(temporaryPath, "wx", 0o600);
    const hash = createHash("sha256");
    const reader = response.body.getReader();
    let totalBytes = 0;
    try {
      while (true) {
        if (controller.signal.aborted) {
          throw createAbortError();
        }
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        totalBytes += value.byteLength;
        if (totalBytes > asset.size) {
          await reader.cancel();
          throw new DomainError(
            "voice_local_speech_download_failed",
            "A local speech download exceeded its expected size.",
          );
        }
        hash.update(value);
        await writeAll(file, value);
      }
    } finally {
      reader.releaseLock();
    }
    if (totalBytes !== asset.size || hash.digest("hex") !== asset.sha256) {
      throw new DomainError(
        "voice_local_speech_download_failed",
        "A local speech download failed its integrity check.",
      );
    }
    await file.sync();
    await file.close();
    file = null;
    await rename(temporaryPath, destination);
    committed = true;
  } catch (error) {
    if (signal?.aborted) {
      throw createAbortError();
    }
    if (timedOut) {
      throw new DomainError(
        "voice_local_speech_timeout",
        "Downloading local speech files timed out.",
        { cause: error },
      );
    }
    if (error instanceof DomainError) {
      throw error;
    }
    throw new DomainError(
      "voice_local_speech_download_failed",
      "A local speech runtime or voice file could not be downloaded.",
      { cause: error },
    );
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
    if (file) {
      try {
        await file.close();
      } catch (error) {
        log.warn("Failed to close a temporary local speech asset", { error: String(error) });
      }
    }
    if (!committed) {
      await removeTemporaryPath(temporaryPath);
    }
  }
}

export async function readLocalSpeechStderr(stream: ReadableStream<Uint8Array>): Promise<string> {
  const maxBytes = 8 * 1024;
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (total < maxBytes) {
        const retained = value.subarray(0, maxBytes - total);
        if (retained.byteLength > 0) {
          chunks.push(retained);
          total += retained.byteLength;
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

async function extractNpmTarball(
  archivePath: string,
  destination: string,
  members: string[],
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    throw createAbortError();
  }

  await mkdir(destination, { recursive: true, mode: 0o700 });

  let child: Bun.Subprocess;
  try {
    child = Bun.spawn(
      ["tar", "-xzf", archivePath, "-C", destination, "--strip-components=1", ...members],
      {
        cwd: destination,
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
      },
    );
  } catch (error) {
    throw new DomainError(
      "voice_local_speech_download_failed",
      "The local speech runtime archive could not be extracted.",
      { cause: error },
    );
  }

  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, LOCAL_TTS_EXTRACT_TIMEOUT_MS);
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
      "voice_local_speech_download_failed",
      "The local speech runtime extraction diagnostics are unavailable.",
    );
  }
  const stderr = readLocalSpeechStderr(stderrStream);
  try {
    const exitCode = await child.exited;
    const stderrText = await stderr;
    if (signal?.aborted) {
      throw createAbortError();
    }
    if (timedOut) {
      throw new DomainError(
        "voice_local_speech_timeout",
        "Extracting the local speech runtime timed out.",
      );
    }
    if (exitCode !== 0) {
      log.warn("Local speech runtime archive extraction failed", {
        exitCode,
        stderr: stderrText.slice(0, 1_000),
      });
      throw new DomainError(
        "voice_local_speech_download_failed",
        "The local speech runtime archive could not be extracted.",
      );
    }
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
  }
}

function awaitWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(createAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    const cleanup = (): void => signal.removeEventListener("abort", onAbort);
    const onAbort = (): void => {
      cleanup();
      reject(createAbortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}

async function withSharedOperation<T>(
  key: string,
  signal: AbortSignal | undefined,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (signal?.aborted) {
    throw createAbortError();
  }
  let pending = pendingOperations.get(key) as PendingOperation<T> | undefined;
  if (pending?.controller.signal.aborted) {
    await awaitWithAbort(
      pending.promise.then(() => undefined, () => undefined),
      signal,
    );
    return await withSharedOperation(key, signal, operation);
  }
  if (!pending) {
    const controller = new AbortController();
    const entry: PendingOperation<T> = {
      promise: Promise.resolve().then(() => operation(controller.signal)),
      controller,
      waiters: 0,
      settled: false,
    };
    pending = entry;
    pendingOperations.set(key, entry);
    const finish = (): void => {
      entry.settled = true;
      if (pendingOperations.get(key) === entry) {
        pendingOperations.delete(key);
      }
    };
    void entry.promise.then(finish, finish);
  }

  pending.waiters += 1;
  try {
    return await awaitWithAbort(pending.promise, signal);
  } finally {
    pending.waiters -= 1;
    if (pending.waiters === 0 && !pending.settled) {
      pending.controller.abort();
    }
  }
}

class LocalSpeechAssetManager {
  async getStatus(): Promise<LocalSpeechStatus> {
    return { available: getSupportedPlatform() !== null };
  }

  async ensureVoice(
    language: VoiceLanguageHint,
    signal?: AbortSignal,
  ): Promise<LocalSpeechVoiceFiles> {
    const definition = voiceDefinitions[language];
    const voiceDirectory = join(
      getDataDir(),
      LOCAL_TTS_DATA_DIRECTORY,
      "voices",
      definition.directory,
    );
    return await withSharedOperation(
      `voice:${voiceDirectory}`,
      signal,
      async (operationSignal) => {
        if (await isVoiceInstalled(voiceDirectory, definition)) {
          return this.voiceFiles(language, voiceDirectory, definition);
        }

        const voiceParent = dirname(voiceDirectory);
        await mkdir(voiceParent, { recursive: true, mode: 0o700 });
        const temporaryDirectory = await mkdtemp(join(
          voiceParent,
          `.${definition.directory}-`,
        ));
        let committed = false;
        try {
          const modelPath = join(temporaryDirectory, definition.model.fileName);
          const voicePath = join(temporaryDirectory, definition.voice.fileName);
          await downloadVerifiedAsset(definition.model, modelPath, operationSignal);
          await downloadVerifiedAsset(definition.voice, voicePath, operationSignal);
          await writeFile(
            join(temporaryDirectory, ".complete"),
            expectedVoiceMarker(definition),
            { mode: 0o600 },
          );

          if (await isVoiceInstalled(voiceDirectory, definition)) {
            return this.voiceFiles(language, voiceDirectory, definition);
          }
          if (await pathExists(voiceDirectory)) {
            await rm(voiceDirectory, { recursive: true, force: true });
          }
          await rename(temporaryDirectory, voiceDirectory);
          committed = true;
          return this.voiceFiles(language, voiceDirectory, definition);
        } catch (error) {
          if (await isVoiceInstalled(voiceDirectory, definition)) {
            return this.voiceFiles(language, voiceDirectory, definition);
          }
          throw error;
        } finally {
          if (!committed) {
            await removeTemporaryPath(temporaryDirectory);
          }
        }
      },
    );
  }

  async ensureRuntime(signal?: AbortSignal): Promise<LocalSpeechRuntimeFiles> {
    const platform = getSupportedPlatform();
    if (!platform) {
      throw new DomainError(
        "voice_local_speech_unsupported_platform",
        "Local speech is not supported on this server platform.",
      );
    }

    const runtimeName = `${platform.platform}-${platform.arch}-${RUNTIME_VERSION}`;
    const runtimeDirectory = join(
      getDataDir(),
      LOCAL_TTS_DATA_DIRECTORY,
      "runtime",
      runtimeName,
    );
    return await withSharedOperation(
      `runtime:${runtimeDirectory}`,
      signal,
      async (operationSignal) => {
        if (await isRuntimeInstalled(runtimeDirectory, platform)) {
          return runtimeFilesFor(runtimeDirectory, platform);
        }

        const runtimeParent = dirname(runtimeDirectory);
        await mkdir(runtimeParent, { recursive: true, mode: 0o700 });
        const temporaryDirectory = await mkdtemp(join(
          runtimeParent,
          `.install-${runtimeName}-`,
        ));
        try {
          const archivesDir = join(temporaryDirectory, "archives");
          const stageDir = join(temporaryDirectory, "stage");
          await mkdir(archivesDir, { recursive: true, mode: 0o700 });
          await mkdir(stageDir, { recursive: true, mode: 0o700 });

          const ortNodeArchive = join(archivesDir, RUNTIME_ASSETS.onnxruntimeNode.fileName);
          const espeakArchive = join(archivesDir, RUNTIME_ASSETS.espeakNg.fileName);

          await Promise.all([
            downloadVerifiedAsset(RUNTIME_ASSETS.onnxruntimeNode, ortNodeArchive, operationSignal),
            downloadVerifiedAsset(RUNTIME_ASSETS.espeakNg, espeakArchive, operationSignal),
          ]);

          const binPrefix = `package/bin/napi-v6/${platform.platform}/${platform.arch}`;
          await extractNpmTarball(
            ortNodeArchive,
            join(stageDir, "onnxruntime"),
            [
              `${binPrefix}/onnxruntime_binding.node`,
              `${binPrefix}/${platform.sharedLibraryName}`,
            ],
            operationSignal,
          );
          await extractNpmTarball(
            espeakArchive,
            join(stageDir, "espeak-ng"),
            [
              "package/espeak-ng.js",
              "package/espeak-ng.data",
            ],
            operationSignal,
          );

          await writeFile(
            join(stageDir, ".complete"),
            expectedRuntimeMarker(platform),
            { mode: 0o600 },
          );

          if (!await isRuntimeInstalled(stageDir, platform)) {
            throw new DomainError(
              "voice_local_speech_download_failed",
              "The local speech runtime archive is missing required files.",
            );
          }

          if (await isRuntimeInstalled(runtimeDirectory, platform)) {
            return runtimeFilesFor(runtimeDirectory, platform);
          }
          if (await pathExists(runtimeDirectory)) {
            await rm(runtimeDirectory, { recursive: true, force: true });
          }
          await rename(stageDir, runtimeDirectory);
          return runtimeFilesFor(runtimeDirectory, platform);
        } catch (error) {
          if (await isRuntimeInstalled(runtimeDirectory, platform)) {
            return runtimeFilesFor(runtimeDirectory, platform);
          }
          throw error;
        } finally {
          await removeTemporaryPath(temporaryDirectory);
        }
      },
    );
  }

  private voiceFiles(
    language: VoiceLanguageHint,
    directory: string,
    definition: LocalSpeechVoiceDefinition,
  ): LocalSpeechVoiceFiles {
    return {
      language,
      modelPath: join(directory, definition.model.fileName),
      voicePath: join(directory, definition.voice.fileName),
    };
  }
}

export const localSpeechAssetManager = new LocalSpeechAssetManager();
