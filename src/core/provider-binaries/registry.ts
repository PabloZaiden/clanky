/**
 * Cached npm registry latest-version lookups for native provider CLI packages.
 */

import { z } from "zod";
import { parseProviderBinaryVersion } from "./catalog";

const NPM_REGISTRY_BASE_URL = "https://registry.npmjs.org";
const LATEST_VERSION_CACHE_TTL_MS = 5 * 60 * 1000;
const LATEST_VERSION_FETCH_TIMEOUT_MS = 8_000;

function resolveDefaultRegistryBaseUrl(): string {
  const configured = process.env["npm_config_registry"]?.trim();
  if (!configured) return NPM_REGISTRY_BASE_URL;
  try {
    const parsed = new URL(configured);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString().replace(/\/+$/, "");
    }
  } catch {
    // Ignore invalid environment override and fall back to the public registry.
  }
  return NPM_REGISTRY_BASE_URL;
}

const NpmLatestPackageSchema = z.object({
  version: z.string().min(1),
});

export interface LatestVersionLookupResult {
  version: string | null;
  error: string | null;
}

interface CachedLookup {
  version: string;
  fetchedAtMs: number;
}

export type RegistryFetchFn = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

function createAbortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

function awaitWithAbortSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(createAbortError(signal));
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

export class ProviderBinaryRegistry {
  private readonly cache = new Map<string, CachedLookup>();
  private readonly inflight = new Map<string, Promise<LatestVersionLookupResult>>();

  constructor(
    private readonly fetchFn: RegistryFetchFn = (input, init) => fetch(input, init),
    private readonly registryBaseUrl?: string,
  ) {}

  async getLatestVersion(
    packageName: string,
    options: { refresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<LatestVersionLookupResult> {
    if (options.signal?.aborted) {
      throw createAbortError(options.signal);
    }

    if (options.refresh) {
      return await this.fetchLatestVersion(packageName, options.signal);
    }

    const now = Date.now();
    const cached = this.cache.get(packageName);
    if (cached && now - cached.fetchedAtMs < LATEST_VERSION_CACHE_TTL_MS) {
      return { version: cached.version, error: null };
    }

    let request = this.inflight.get(packageName);
    if (!request) {
      // Keep shared lookups independent of any single caller's abort signal.
      request = this.fetchLatestVersion(packageName).finally(() => {
        if (this.inflight.get(packageName) === request) {
          this.inflight.delete(packageName);
        }
      });
      this.inflight.set(packageName, request);
    }

    return await awaitWithAbortSignal(request, options.signal);
  }

  private async fetchLatestVersion(
    packageName: string,
    callerSignal?: AbortSignal,
  ): Promise<LatestVersionLookupResult> {
    const timeoutSignal = AbortSignal.timeout(LATEST_VERSION_FETCH_TIMEOUT_MS);
    const signal = callerSignal
      ? AbortSignal.any([callerSignal, timeoutSignal])
      : timeoutSignal;

    const encodedPackage = encodeURIComponent(packageName);
    const baseUrl = (this.registryBaseUrl ?? resolveDefaultRegistryBaseUrl()).replace(/\/+$/, "");
    const url = `${baseUrl}/${encodedPackage}/latest`;

    try {
      const response = await this.fetchFn(url, {
        method: "GET",
        headers: {
          accept: "application/json",
        },
        signal,
      });
      if (!response.ok) {
        return {
          version: null,
          error: `Registry lookup returned HTTP ${response.status}.`,
        };
      }
      const payload = NpmLatestPackageSchema.safeParse(await response.json());
      if (!payload.success) {
        return {
          version: null,
          error: "Registry returned an unexpected version payload.",
        };
      }
      const normalized = parseProviderBinaryVersion(payload.data.version);
      if (!normalized) {
        return {
          version: null,
          error: "Registry returned an invalid version string.",
        };
      }
      this.cache.set(packageName, {
        version: normalized,
        fetchedAtMs: Date.now(),
      });
      return { version: normalized, error: null };
    } catch (error) {
      if (callerSignal?.aborted) {
        throw error;
      }
      return {
        version: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  clearCache(): void {
    this.cache.clear();
  }
}

export const providerBinaryRegistry = new ProviderBinaryRegistry();
