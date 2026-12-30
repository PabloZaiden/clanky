import { ClientAuthorizationError, authorizeClient, refreshClientCredentials, revokeClientCredentials } from "./client-auth";
import { retireMacNativePreviews } from "./native-previews";
import {
  browserClientCredentialStore, clientStorageKey, credentialsKey, readClientCredentials, withClientCredentialLock,
  type WebAppClientCredentials, type WebAppClientCredentialStore,
} from "./client-credentials";
import { readStorage, writeStorage } from "./storage";
import { recordClientSessionDiagnostic, startClientSessionDiagnostics } from "./client-session-diagnostics";
import { beginPerformanceSpan, performanceFailure } from "./performance-stats";
import { initializeFrontendAlignment, reportFrontendAlignmentEndpoint } from "./frontend-alignment";
import { DEMO_CONTROLLER_ENDPOINT, isDemoControllerEndpoint, startDemoStorage } from "@/client-sdk/demo/storage";
import { startDemoController, stopDemoController } from "@/client-sdk/demo/controller";
import { clearWorkspaceIconCache } from "@/lib/workspace-icon-cache";

declare global {
  interface Window {
    clankyLocalController?: boolean;
  }
}

export interface WebAppRemoteClientOptions {
  credentialStore?: WebAppClientCredentialStore;
  openAuthorizationUrl?: (url: string) => void | Promise<void>;
}

export interface WebAppClientSession {
  enabled: boolean;
  ready: boolean;
  localController: boolean;
  endpoint?: string;
  authenticated: boolean;
  generation: number;
  demo?: boolean;
  error?: Error;
}

let state: WebAppClientSession = { enabled: false, ready: true, localController: false, authenticated: false, generation: 0 };
let credentials: WebAppClientCredentials | undefined;
let store = browserClientCredentialStore;
let nativeOpen: WebAppRemoteClientOptions["openAuthorizationUrl"];
let hydration: Promise<void> | undefined;
let refresh: Promise<string> | undefined;
let login: AbortController | undefined;
let externalStorageScope: (() => string) | undefined;
const listeners = new Set<() => void>();

function update(change: Partial<WebAppClientSession>): void {
  state = { ...state, ...change };
  if (state.enabled) {
    reportFrontendAlignmentEndpoint(state.endpoint);
  }
  for (const listener of listeners) listener();
}

export function normalizeClientEndpoint(value: string): string {
  const url = new URL(value.trim());
  if (url.hostname === "demo-controller" && !isDemoControllerEndpoint(value)) {
    throw new Error("Use exactly https://demo-controller for the in-browser demo.");
  }
  if (url.username || url.password || url.search || url.hash
    || !["http:", "https:"].includes(url.protocol)) {
    throw new Error("Enter an HTTP(S) API URL without credentials, query or fragment.");
  }
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new Error("Remote API servers require HTTPS.");
  }
  return url.toString().replace(/\/+$/, "");
}

export function configureRemoteClient(defaultEndpoint?: string, options: WebAppRemoteClientOptions = {}): void {
  startClientSessionDiagnostics();
  initializeFrontendAlignment();
  if (options.credentialStore) {
    if (hydration) throw new Error("Configure native credential storage before rendering the application.");
    store = options.credentialStore;
  }
  if (options.openAuthorizationUrl) nativeOpen = options.openAuthorizationUrl;
  if (state.enabled) return;
  const localController = window.clankyLocalController === true;
  try {
    let endpoint = defaultEndpoint;
    if (localController) {
      if (!endpoint) throw new Error("The local controller endpoint is missing.");
    } else {
      const saved = readStorage(clientStorageKey("endpoint"));
      if (!saved.ok) throw saved.error;
      endpoint = saved.value ?? endpoint;
    }
    const normalized = endpoint ? normalizeClientEndpoint(endpoint) : undefined;
    update({ enabled: true, ready: false, localController,
      endpoint: normalized && !isDemoControllerEndpoint(normalized) ? normalized : undefined });
  } catch (error) {
    update({ enabled: true, ready: true, localController, error: error instanceof Error ? error : new Error(String(error)) });
  }
  if (listeners.size) window.addEventListener("storage", storageChanged);
}

export function getClientSession(): WebAppClientSession { return state; }
function storageChanged(event: StorageEvent): void {
  if (state.demo) return;
  if (event.storageArea !== window.localStorage) return;
  if (event.key === null || !state.localController && event.key === clientStorageKey("endpoint")) {
    window.location.reload();
    return;
  }
  const endpoint = state.endpoint;
  if (!endpoint || store !== browserClientCredentialStore || event.key !== credentialsKey(endpoint)) return;
  void readClientCredentials(store, endpoint).then(saved => {
    if (saved?.clientId !== credentials?.clientId) window.location.reload();
  }).catch(error => {
    credentials = undefined;
    update({ authenticated: false, generation: state.generation + 1, error: error instanceof Error ? error : new Error(String(error)) });
  });
}

export function subscribeClientSession(listener: () => void): () => void {
  if (!listeners.size && state.enabled) window.addEventListener("storage", storageChanged);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size && state.enabled) window.removeEventListener("storage", storageChanged);
  };
}

export function getClientStorageScope(): string {
  if (state.demo) return `demo:${state.generation}`;
  if (externalStorageScope) return externalStorageScope();
  return state.enabled ? `${state.endpoint ?? ""}:${credentials?.clientId ?? ""}` : "";
}

export function configureExternalClientStorageScope(scope: () => string): void {
  if (state.enabled) throw new Error("A remote API session cannot also use an external client profile.");
  externalStorageScope = scope;
}

export function clientScopedStorageKey(key: string): string {
  const scope = getClientStorageScope();
  return scope ? `${key}:client:${encodeURIComponent(scope)}` : key;
}

export async function initializeClientSession(): Promise<void> {
  if (!state.enabled || state.ready) return;
  hydration ??= (async () => {
    const endpoint = state.endpoint;
    const generation = state.generation;
    const end = beginPerformanceSpan("session-restore");
    try {
      const saved = endpoint
        ? await (window.clankyClientCredentialLock && store === browserClientCredentialStore
          ? withClientCredentialLock(endpoint, () => readClientCredentials(store, endpoint), undefined, store)
          : readClientCredentials(store, endpoint))
        : undefined;
      end?.(state.generation === generation ? "ok" : "aborted");
      if (state.generation !== generation) return;
      credentials = saved;
      recordClientSessionDiagnostic(saved ? "restored" : "credentials-missing");
      update({ ready: true, authenticated: saved !== undefined, error: undefined });
    } catch (error) {
      end?.(performanceFailure(error));
      recordClientSessionDiagnostic("restore-failed", { reason: "storage-error" });
      if (state.generation === generation) update({
        ready: true, error: error instanceof Error ? error : new Error(String(error)),
      });
    }
  })();
  await hydration;
}

export async function selectClientEndpoint(endpoint: string): Promise<void> {
  if (state.localController) throw new Error("Use the API connection mode to choose a different server.");
  const normalized = normalizeClientEndpoint(endpoint);
  if (isDemoControllerEndpoint(normalized)) {
    login?.abort();
    // Finish real credential rotation before switching to in-memory storage.
    while (refresh) await refresh;
    await retireMacNativePreviews(credentials);
    startDemoStorage();
    startDemoController();
    credentials = undefined;
    hydration = undefined;
    update({ endpoint: DEMO_CONTROLLER_ENDPOINT, ready: true, authenticated: true, demo: true,
      generation: state.generation + 1, error: undefined });
    window.addEventListener("pagehide", stopDemoController, { once: true });
    window.addEventListener("pageshow", (event: PageTransitionEvent) => {
      if (event.persisted) window.location.reload();
    }, { once: true });
    return;
  }
  if (state.demo) {
    const result = writeStorage(clientStorageKey("endpoint"), normalized, { persistent: true });
    if (!result.ok) throw result.error;
    window.location.reload();
    return;
  }
  const previous = state.endpoint;
  if (previous) await withClientCredentialLock(previous, async () => {
    if (window.clankyPreviews?.supportsAppLifetime) {
      await retireMacNativePreviews(await readClientCredentials(store, previous) ?? credentials);
    }
    await store.remove(previous);
  }, undefined, store);
  const result = writeStorage(clientStorageKey("endpoint"), normalized);
  if (!result.ok) throw result.error;
  recordClientSessionDiagnostic("server-changed");
  login?.abort();
  // A fresh JavaScript context also retires application-owned caches and pending work.
  window.location.reload();
}

export function hasNativeAuthorizationBrowser(): boolean { return nativeOpen !== undefined; }

export async function loginClient(onVerification: (info: { url: string; code: string }) => void): Promise<void> {
  if (state.demo) throw new Error("Demo does not use authentication.");
  const endpoint = state.endpoint;
  if (!endpoint) throw new Error("Choose an API server first.");
  login?.abort();
  const controller = new AbortController();
  login = controller;
  const generation = state.generation;
  try {
    const next = await authorizeClient({
      baseUrl: endpoint,
      signal: controller.signal,
      onVerification(info) {
        onVerification(info);
        if (nativeOpen) void Promise.resolve(nativeOpen(info.url)).catch(error => {
          controller.abort(new Error("Unable to open the authorization browser.", { cause: error }));
        });
      },
    });
    controller.signal.throwIfAborted();
    if (state.generation !== generation) throw new Error("The selected server changed during authorization.");
    await withClientCredentialLock(endpoint, async () => {
      controller.signal.throwIfAborted();
      if (state.generation !== generation) throw new Error("The selected server changed during authorization.");
      await store.write(next);
      if (controller.signal.aborted || state.generation !== generation) {
        await store.remove(endpoint);
        controller.signal.throwIfAborted();
        throw new Error("The selected server changed during authorization.");
      }
      credentials = next;
      recordClientSessionDiagnostic("signed-in");
      update({ authenticated: true, generation: generation + 1, error: undefined });
    }, controller.signal, store);
  } finally {
    if (login === controller) login = undefined;
  }
}

export function cancelClientLogin(): void { login?.abort(); }

export async function logoutClient(): Promise<void> {
  if (state.demo) {
    window.location.reload();
    return;
  }
  const scope = getClientStorageScope();
  const endpoint = state.endpoint;
  let previous = credentials;
  login?.abort();
  try {
    await clearWorkspaceIconCache(scope || undefined);
    if (endpoint) await withClientCredentialLock(endpoint, async () => {
      previous = await readClientCredentials(store, endpoint) ?? previous;
      await retireMacNativePreviews(previous);
      await store.remove(endpoint);
      recordClientSessionDiagnostic("signed-out");
    }, undefined, store);
    if (previous) await revokeClientCredentials(previous);
    window.location.reload();
  } catch (error) {
    credentials = undefined;
    update({ authenticated: false, generation: state.generation + 1, error: error instanceof Error ? error : new Error(String(error)) });
    throw error;
  }
}

export function invalidateClientSession(): void {
  if (state.demo) {
    window.location.reload();
    return;
  }
  credentials = undefined;
  update({ authenticated: false, generation: state.generation + 1 });
}

export async function clientAccessToken(rejectedToken?: string): Promise<string> {
  if (state.demo) throw new Error("Demo does not use credentials.");
  const current = credentials;
  if (!current || current.baseUrl !== state.endpoint) throw new Error("Sign in to the selected API server.");
  if (rejectedToken && current.accessToken !== rejectedToken) return current.accessToken;
  if (!rejectedToken && current.expiresAt > Date.now() + 15_000) return current.accessToken;
  refresh ??= refreshSession(current).finally(() => { refresh = undefined; });
  return await refresh;
}

async function refreshSession(previous: WebAppClientCredentials): Promise<string> {
  recordClientSessionDiagnostic("refresh-started");
  const end = beginPerformanceSpan("token-refresh");
  const generation = state.generation;
  const renew = async () => {
    const saved = await readClientCredentials(store, previous.baseUrl);
    if (!saved || saved.clientId !== previous.clientId) {
      return { error: new ClientAuthorizationError("The browser session changed. Sign in again.", "session_changed", 400), invalidate: true };
    }
    let next = saved;
    if (saved.accessToken === previous.accessToken || saved.expiresAt <= Date.now() + 15_000) {
      const pending = { ...saved, refreshAttempt: saved.refreshAttempt ?? crypto.randomUUID() };
      if (!saved.refreshAttempt) await store.write(pending);
      try {
        next = await refreshClientCredentials(pending);
      } catch (error) {
        const invalidate = error instanceof ClientAuthorizationError && error.status === 400
          && (error.code === "invalid_grant" || error.code === "invalid_client");
        if (invalidate && state.generation === generation) {
          await store.remove(previous.baseUrl);
          recordClientSessionDiagnostic("credentials-removed", { status: error.status, reason: "authorization-rejected" });
        }
        // The native lock can confirm the pending attempt even when the request failed.
        return { error, invalidate };
      }
    }
    if (state.generation !== generation || state.endpoint !== next.baseUrl) {
      throw new Error("The selected server changed while renewing authorization.");
    }
    await store.write(next);
    if (state.generation !== generation) {
      await store.remove(previous.baseUrl);
      throw new Error("The selected server changed while saving authorization.");
    }
    credentials = next;
    recordClientSessionDiagnostic("refresh-succeeded");
    return { token: next.accessToken };
  };
  try {
    const result = await withClientCredentialLock(previous.baseUrl, renew, undefined, store);
    if ("error" in result) {
      if (result.invalidate && state.generation === generation) invalidateClientSession();
      throw result.error;
    }
    end?.("ok");
    return result.token;
  } catch (error) {
    end?.(performanceFailure(error), error instanceof ClientAuthorizationError ? error.status : undefined);
    const diagnostic = error instanceof ClientAuthorizationError
      ? error.code === "session_changed"
        ? { reason: "session-changed" as const }
        : { status: error.status, reason: "authorization-rejected" as const }
      : { reason: error instanceof TypeError || error instanceof DOMException
        && ["AbortError", "TimeoutError", "NetworkError"].includes(error.name)
        ? "request-error" as const : "unexpected-error" as const };
    recordClientSessionDiagnostic("refresh-failed", diagnostic);
    throw error;
  }
}
