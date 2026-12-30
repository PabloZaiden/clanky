import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import {
  appRequest,
  createLogger,
  getWebAppRuntimeSnapshot,
  subscribeWebAppRuntime,
  useWebAppRuntime,
} from "@pablozaiden/webapp/web";
import {
  WORKSPACE_ICON_MAX_BYTES,
  type Workspace,
  type WorkspaceIconMetadata,
  type WorkspaceIconMimeType,
} from "@/shared/workspace";

const log = createLogger("workspaceIconCache");

const DB_NAME = "clanky-workspace-icons-v1";
const DB_VERSION = 1;
const STORE_NAME = "icons";
const SCOPE_INDEX = "byScope";

const MAX_MEMORY_ENTRIES = 128;
const MAX_MEMORY_BYTES = 32 * 1024 * 1024;
const MAX_PERSISTED_ENTRIES = 200;
const MAX_PERSISTED_BYTES = 48 * 1024 * 1024;
const TOUCH_INTERVAL_MS = 5 * 60 * 1000;
const DEFERRED_REVOKE_DELAY_MS = 1_000;

export type WorkspaceIconSnapshot =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly url: string }
  | { readonly status: "error"; readonly error: Error };

const LOADING_SNAPSHOT: WorkspaceIconSnapshot = { status: "loading" };

interface MemoryEntry {
  workspaceId: string;
  updatedAt: string;
  mimeType: WorkspaceIconMimeType;
  etag?: string;
  objectUrl: string;
  bytes: number;
  lastUsedAt: number;
  snapshot: Extract<WorkspaceIconSnapshot, { status: "ready" }>;
}

interface FailureEntry {
  workspaceId: string;
  updatedAt: string;
  mimeType: WorkspaceIconMimeType;
  error: Error;
  snapshot: Extract<WorkspaceIconSnapshot, { status: "error" }>;
}

interface PersistedWorkspaceIcon {
  scope: string;
  workspaceId: string;
  updatedAt: string;
  mimeType: WorkspaceIconMimeType;
  etag?: string;
  content: ArrayBuffer;
  bytes: number;
  lastUsedAt: number;
}

interface InFlightLoad {
  scope: string;
  updatedAt: string;
  mimeType: WorkspaceIconMimeType;
  controller: AbortController;
  promise: Promise<void>;
}

let activeScope: string | null = null;
let activeGeneration: number | null = null;
let memoryBytes = 0;
let runtimeSubscribed = false;
let recoveryListenersAttached = false;
let dbPromise: Promise<IDBDatabase | null> | null = null;

const memoryEntries = new Map<string, MemoryEntry>();
const latestDesiredVersion = new Map<string, WorkspaceIconMetadata>();
const inFlight = new Map<string, InFlightLoad>();
const failures = new Map<string, FailureEntry>();
const imageErrorRetried = new Set<string>();
const subscribers = new Map<string, Set<() => void>>();
const pendingRevocations = new Map<string, ReturnType<typeof setTimeout>>();
const sessionErrorSnapshots = new WeakMap<Error, Extract<WorkspaceIconSnapshot, { status: "error" }>>();

function isSameIconVersion(
  left: WorkspaceIconMetadata | undefined,
  right: WorkspaceIconMetadata | undefined,
): boolean {
  return Boolean(
    left
    && right
    && left.updatedAt === right.updatedAt
    && left.mimeType === right.mimeType,
  );
}

function isIconVersionOlder(
  candidate: WorkspaceIconMetadata,
  current: WorkspaceIconMetadata,
): boolean {
  const candidateMs = Date.parse(candidate.updatedAt);
  const currentMs = Date.parse(current.updatedAt);
  if (Number.isFinite(candidateMs) && Number.isFinite(currentMs) && candidateMs !== currentMs) {
    return candidateMs < currentMs;
  }
  return candidate.updatedAt < current.updatedAt;
}

function isStaleWorkspaceLoad(
  scope: string,
  workspaceId: string,
  icon: WorkspaceIconMetadata,
  signal?: AbortSignal,
): boolean {
  if (signal?.aborted || activeScope !== scope) return true;
  const desired = latestDesiredVersion.get(workspaceId);
  if (desired && !isSameIconVersion(desired, icon)) {
    return true;
  }
  return false;
}

function clearWorkspaceVersionTracking(
  scope: string,
  workspaceId: string,
  keepIcon?: WorkspaceIconMetadata,
): void {
  const keepKey = keepIcon
    ? versionKey(scope, workspaceId, keepIcon.updatedAt, keepIcon.mimeType)
    : null;
  const prefix = `${scope}\0${workspaceId}\0`;
  for (const key of [...failures.keys()]) {
    if (key.startsWith(prefix) && key !== keepKey) {
      failures.delete(key);
    }
  }
  for (const key of [...imageErrorRetried]) {
    if (key.startsWith(prefix) && key !== keepKey) {
      imageErrorRetried.delete(key);
    }
  }
  if (failures.size === 0) detachRecoveryListeners();
}

function abortInFlightForWorkspace(
  workspaceId: string,
  keep?: { scope: string; icon: WorkspaceIconMetadata },
): void {
  const current = inFlight.get(workspaceId);
  if (!current) return;
  if (
    keep
    && current.scope === keep.scope
    && current.updatedAt === keep.icon.updatedAt
    && current.mimeType === keep.icon.mimeType
  ) {
    return;
  }
  current.controller.abort();
  inFlight.delete(workspaceId);
}

function getSessionErrorSnapshot(error: Error): Extract<WorkspaceIconSnapshot, { status: "error" }> {
  let snapshot = sessionErrorSnapshots.get(error);
  if (!snapshot) {
    snapshot = { status: "error", error };
    sessionErrorSnapshots.set(error, snapshot);
  }
  return snapshot;
}

function versionKey(scope: string, workspaceId: string, updatedAt: string, mimeType: WorkspaceIconMimeType): string {
  return `${scope}\0${workspaceId}\0${updatedAt}\0${mimeType}`;
}

function workspaceIconPath(workspaceId: string, updatedAt: string): string {
  return `/api/workspaces/${encodeURIComponent(workspaceId)}/icon?updatedAt=${encodeURIComponent(updatedAt)}`;
}

function shouldPersistScope(scope: string): boolean {
  return !scope.startsWith("demo:") && typeof globalThis.indexedDB !== "undefined";
}

function isDocumentVisibleAndOnline(): boolean {
  const hidden = typeof document !== "undefined" && document.hidden;
  const offline = typeof navigator !== "undefined" && navigator.onLine === false;
  return !hidden && !offline;
}

function normalizeIconMimeType(header: string | null): WorkspaceIconMimeType | null {
  const normalized = header?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (normalized === "image/svg+xml") return "image/svg+xml";
  if (normalized === "image/x-icon" || normalized === "image/vnd.microsoft.icon") {
    return "image/x-icon";
  }
  return null;
}

function scheduleObjectUrlRevocation(url: string, immediate = false): void {
  const existing = pendingRevocations.get(url);
  if (existing !== undefined) {
    clearTimeout(existing);
    pendingRevocations.delete(url);
  }
  if (immediate) {
    URL.revokeObjectURL(url);
    return;
  }
  const timer = setTimeout(() => {
    pendingRevocations.delete(url);
    URL.revokeObjectURL(url);
  }, DEFERRED_REVOKE_DELAY_MS);
  pendingRevocations.set(url, timer);
}

function flushPendingRevocations(): void {
  for (const [url, timer] of pendingRevocations) {
    clearTimeout(timer);
    URL.revokeObjectURL(url);
  }
  pendingRevocations.clear();
}

function notifyWorkspace(workspaceId: string): void {
  const listeners = subscribers.get(workspaceId);
  if (!listeners) return;
  for (const listener of [...listeners]) {
    listener();
  }
}

function notifyAllSubscribers(): void {
  for (const workspaceId of [...subscribers.keys()]) {
    notifyWorkspace(workspaceId);
  }
}

function handleRecoveryTrigger(): void {
  if (!isDocumentVisibleAndOnline()) return;
  if (failures.size === 0) {
    detachRecoveryListeners();
    return;
  }
  const scope = activeScope;
  const pending = [...failures.values()];
  failures.clear();
  imageErrorRetried.clear();
  detachRecoveryListeners();

  const notified = new Set<string>();
  for (const failure of pending) {
    if (!notified.has(failure.workspaceId)) {
      notified.add(failure.workspaceId);
      notifyWorkspace(failure.workspaceId);
    }
    if (scope !== null && (subscribers.get(failure.workspaceId)?.size ?? 0) > 0) {
      const icon = { updatedAt: failure.updatedAt, mimeType: failure.mimeType };
      if (!isStaleWorkspaceLoad(scope, failure.workspaceId, icon)) {
        ensureWorkspaceIconLoaded(scope, failure.workspaceId, icon);
      }
    }
  }
}

function attachRecoveryListeners(): void {
  if (recoveryListenersAttached || typeof window === "undefined" || typeof document === "undefined") {
    return;
  }
  recoveryListenersAttached = true;
  window.addEventListener("online", handleRecoveryTrigger);
  window.addEventListener("focus", handleRecoveryTrigger);
  document.addEventListener("visibilitychange", handleRecoveryTrigger);
}

function detachRecoveryListeners(): void {
  if (!recoveryListenersAttached || typeof window === "undefined" || typeof document === "undefined") {
    return;
  }
  recoveryListenersAttached = false;
  window.removeEventListener("online", handleRecoveryTrigger);
  window.removeEventListener("focus", handleRecoveryTrigger);
  document.removeEventListener("visibilitychange", handleRecoveryTrigger);
}

function resetMemoryState(revokeImmediately = false): void {
  for (const load of inFlight.values()) {
    load.controller.abort();
  }
  inFlight.clear();
  for (const entry of memoryEntries.values()) {
    scheduleObjectUrlRevocation(entry.objectUrl, revokeImmediately);
  }
  memoryEntries.clear();
  latestDesiredVersion.clear();
  memoryBytes = 0;
  failures.clear();
  imageErrorRetried.clear();
  detachRecoveryListeners();
  if (revokeImmediately) {
    flushPendingRevocations();
  }
  notifyAllSubscribers();
}

function synchronizeRuntimeScope(scope: string, generation: number, ready: boolean, error?: Error): void {
  if (!ready || error) {
    if (memoryEntries.size > 0 || latestDesiredVersion.size > 0 || inFlight.size > 0 || failures.size > 0) {
      resetMemoryState(true);
    }
    activeScope = scope;
    activeGeneration = generation;
    return;
  }
  if (activeScope !== scope) {
    if (activeScope !== null) {
      resetMemoryState(true);
    }
    activeScope = scope;
    activeGeneration = generation;
    return;
  }
  if (activeGeneration !== generation) {
    activeGeneration = generation;
    if (failures.size > 0) {
      const affected = new Set([...failures.values()].map((item) => item.workspaceId));
      failures.clear();
      imageErrorRetried.clear();
      detachRecoveryListeners();
      for (const workspaceId of affected) {
        notifyWorkspace(workspaceId);
      }
    }
  }
}

function ensureRuntimeSubscribed(): void {
  if (runtimeSubscribed) return;
  runtimeSubscribed = true;
  const sync = (): void => {
    const runtime = getWebAppRuntimeSnapshot();
    synchronizeRuntimeScope(runtime.scope, runtime.generation, runtime.ready, runtime.error);
  };
  subscribeWebAppRuntime(sync);
  sync();
}

function setMemoryEntry(entry: MemoryEntry): void {
  const existing = memoryEntries.get(entry.workspaceId);
  if (existing) {
    memoryBytes -= existing.bytes;
    memoryEntries.delete(entry.workspaceId);
    if (existing.objectUrl !== entry.objectUrl) {
      scheduleObjectUrlRevocation(existing.objectUrl);
    }
  }
  memoryEntries.set(entry.workspaceId, entry);
  memoryBytes += entry.bytes;
  evictMemoryLru();
}

function removeMemoryEntry(workspaceId: string, immediate = false): void {
  const existing = memoryEntries.get(workspaceId);
  if (!existing) return;
  memoryEntries.delete(workspaceId);
  memoryBytes -= existing.bytes;
  scheduleObjectUrlRevocation(existing.objectUrl, immediate);
}

function evictMemoryLru(): void {
  if (memoryEntries.size <= MAX_MEMORY_ENTRIES && memoryBytes <= MAX_MEMORY_BYTES) {
    return;
  }
  for (const [workspaceId, entry] of [...memoryEntries.entries()]) {
    if (memoryEntries.size <= MAX_MEMORY_ENTRIES && memoryBytes <= MAX_MEMORY_BYTES) {
      break;
    }
    if ((subscribers.get(workspaceId)?.size ?? 0) > 0) {
      continue;
    }
    memoryEntries.delete(workspaceId);
    memoryBytes -= entry.bytes;
    scheduleObjectUrlRevocation(entry.objectUrl);
  }
}

function openIconDatabase(): Promise<IDBDatabase | null> {
  if (typeof globalThis.indexedDB === "undefined") {
    return Promise.resolve(null);
  }
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const request = globalThis.indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: ["scope", "workspaceId"] });
          store.createIndex(SCOPE_INDEX, "scope", { unique: false });
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        resolve(db);
      };
      request.onerror = () => {
        dbPromise = null;
        resolve(null);
      };
      request.onblocked = () => {
        dbPromise = null;
        resolve(null);
      };
    } catch {
      dbPromise = null;
      resolve(null);
    }
  });
  return dbPromise;
}

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed."));
  });
}

function idbTransactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed."));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted."));
  });
}

async function readPersistedIcon(scope: string, workspaceId: string): Promise<PersistedWorkspaceIcon | null> {
  if (!shouldPersistScope(scope)) return null;
  try {
    const db = await openIconDatabase();
    if (!db) return null;
    const tx = db.transaction(STORE_NAME, "readonly");
    const record = await idbRequest(tx.objectStore(STORE_NAME).get([scope, workspaceId])) as PersistedWorkspaceIcon | undefined;
    if (
      !record
      || typeof record.updatedAt !== "string"
      || (record.mimeType !== "image/svg+xml" && record.mimeType !== "image/x-icon")
      || !(record.content instanceof ArrayBuffer)
      || record.content.byteLength === 0
      || record.content.byteLength > WORKSPACE_ICON_MAX_BYTES
    ) {
      return null;
    }
    return record;
  } catch {
    return null;
  }
}

async function writePersistedIcon(record: PersistedWorkspaceIcon): Promise<void> {
  if (!shouldPersistScope(record.scope)) return;
  if (isStaleWorkspaceLoad(record.scope, record.workspaceId, {
    updatedAt: record.updatedAt,
    mimeType: record.mimeType,
  })) {
    return;
  }
  try {
    const db = await openIconDatabase();
    if (!db) return;
    if (isStaleWorkspaceLoad(record.scope, record.workspaceId, {
      updatedAt: record.updatedAt,
      mimeType: record.mimeType,
    })) {
      return;
    }
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put(record);
    await idbTransactionDone(tx);
    await prunePersistedIcons(db);
  } catch {
    // Persistence is a best-effort optimization; memory cache still works.
  }
}

async function prunePersistedIcons(db: IDBDatabase): Promise<void> {
  const tx = db.transaction(STORE_NAME, "readwrite");
  const store = tx.objectStore(STORE_NAME);
  const items: Array<{ key: IDBValidKey; bytes: number; lastUsedAt: number }> = [];
  let totalBytes = 0;

  await new Promise<void>((resolve, reject) => {
    const cursorRequest = store.openCursor();
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (!cursor) {
        resolve();
        return;
      }
      const value = cursor.value as Partial<PersistedWorkspaceIcon>;
      const bytes = typeof value.bytes === "number" ? value.bytes : 0;
      const lastUsedAt = typeof value.lastUsedAt === "number" ? value.lastUsedAt : 0;
      items.push({ key: cursor.primaryKey, bytes, lastUsedAt });
      totalBytes += bytes;
      cursor.continue();
    };
    cursorRequest.onerror = () => reject(cursorRequest.error ?? new Error("Cursor failed."));
  });

  if (items.length <= MAX_PERSISTED_ENTRIES && totalBytes <= MAX_PERSISTED_BYTES) {
    return;
  }
  items.sort((left, right) => left.lastUsedAt - right.lastUsedAt);
  let remainingCount = items.length;
  for (const item of items) {
    if (remainingCount <= MAX_PERSISTED_ENTRIES && totalBytes <= MAX_PERSISTED_BYTES) {
      break;
    }
    store.delete(item.key);
    remainingCount -= 1;
    totalBytes -= item.bytes;
  }
  await idbTransactionDone(tx);
}

async function deletePersistedIcon(scope: string, workspaceId: string): Promise<void> {
  if (!shouldPersistScope(scope)) return;
  try {
    const db = await openIconDatabase();
    if (!db) return;
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).delete([scope, workspaceId]);
    await idbTransactionDone(tx);
  } catch {
    // Ignore best-effort cleanup errors.
  }
}

async function deletePersistedScope(scope?: string): Promise<void> {
  if (scope !== undefined && !shouldPersistScope(scope)) return;
  if (typeof globalThis.indexedDB === "undefined") return;
  try {
    const db = await openIconDatabase();
    if (!db) return;
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    if (scope === undefined) {
      store.clear();
    } else {
      const index = store.index(SCOPE_INDEX);
      await new Promise<void>((resolve, reject) => {
        const cursorRequest = index.openKeyCursor(IDBKeyRange.only(scope));
        cursorRequest.onsuccess = () => {
          const cursor = cursorRequest.result;
          if (!cursor) {
            resolve();
            return;
          }
          store.delete(cursor.primaryKey);
          cursor.continue();
        };
        cursorRequest.onerror = () => reject(cursorRequest.error ?? new Error("Cursor failed."));
      });
    }
    await idbTransactionDone(tx);
  } catch {
    // Ignore best-effort cleanup errors.
  }
}

async function fetchIconBytes(
  workspaceId: string,
  icon: WorkspaceIconMetadata,
  signal: AbortSignal,
  previousEtag?: string,
): Promise<
  | { status: 304; etag?: string }
  | { status: 200; mimeType: WorkspaceIconMimeType; content: ArrayBuffer; etag?: string }
> {
  const path = workspaceIconPath(workspaceId, icon.updatedAt);
  const response = await appRequest(path, {
    credentials: "same-origin",
    headers: previousEtag ? { "If-None-Match": previousEtag } : undefined,
    signal,
  });
  if (response.status === 304) {
    return { status: 304, etag: response.headers.get("ETag") ?? previousEtag };
  }
  if (!response.ok) {
    throw new Error(`Unable to load image (${response.status}).`);
  }
  const mimeType = normalizeIconMimeType(response.headers.get("content-type"));
  if (!mimeType) {
    throw new Error("Unable to load image (unsupported content type).");
  }
  const content = await response.arrayBuffer();
  if (content.byteLength === 0 || content.byteLength > WORKSPACE_ICON_MAX_BYTES) {
    throw new Error("Unable to load image (invalid icon size).");
  }
  return {
    status: 200,
    mimeType,
    content,
    etag: response.headers.get("ETag") ?? undefined,
  };
}

function storeLoadedIcon(
  scope: string,
  workspaceId: string,
  requestedIcon: WorkspaceIconMetadata,
  mimeType: WorkspaceIconMimeType,
  content: ArrayBuffer,
  etag: string | undefined,
  persist: boolean,
  signal?: AbortSignal,
): void {
  if (isStaleWorkspaceLoad(scope, workspaceId, requestedIcon, signal)) return;
  const now = Date.now();
  const objectUrl = URL.createObjectURL(new Blob([content], { type: mimeType }));
  const key = versionKey(scope, workspaceId, requestedIcon.updatedAt, requestedIcon.mimeType);
  failures.delete(key);
  if (failures.size === 0) detachRecoveryListeners();
  setMemoryEntry({
    workspaceId,
    updatedAt: requestedIcon.updatedAt,
    mimeType,
    etag,
    objectUrl,
    bytes: content.byteLength,
    lastUsedAt: now,
    snapshot: { status: "ready", url: objectUrl },
  });
  notifyWorkspace(workspaceId);
  if (persist) {
    void writePersistedIcon({
      scope,
      workspaceId,
      updatedAt: requestedIcon.updatedAt,
      mimeType,
      etag,
      content,
      bytes: content.byteLength,
      lastUsedAt: now,
    });
  }
}

function recordLoadFailure(
  scope: string,
  workspaceId: string,
  icon: WorkspaceIconMetadata,
  error: Error,
  signal?: AbortSignal,
): void {
  if (isStaleWorkspaceLoad(scope, workspaceId, icon, signal)) return;
  const key = versionKey(scope, workspaceId, icon.updatedAt, icon.mimeType);
  failures.set(key, {
    workspaceId,
    updatedAt: icon.updatedAt,
    mimeType: icon.mimeType,
    error,
    snapshot: { status: "error", error },
  });
  attachRecoveryListeners();
  log.warn("Workspace icon could not be loaded.", { workspaceId, name: error.name });
  notifyWorkspace(workspaceId);
}

function ensureWorkspaceIconLoaded(
  scope: string,
  workspaceId: string,
  icon: WorkspaceIconMetadata,
  options: { skipPersisted?: boolean; alreadyRetried?: boolean } = {},
): void {
  if (activeScope !== scope) return;

  const desired = latestDesiredVersion.get(workspaceId);
  if (desired && isIconVersionOlder(icon, desired)) {
    return;
  }
  if (!isSameIconVersion(desired, icon)) {
    latestDesiredVersion.set(workspaceId, icon);
    abortInFlightForWorkspace(workspaceId, { scope, icon });
    clearWorkspaceVersionTracking(scope, workspaceId, icon);
  }

  const existing = memoryEntries.get(workspaceId);
  if (
    !options.skipPersisted
    && existing
    && existing.updatedAt === icon.updatedAt
    && existing.mimeType === icon.mimeType
  ) {
    existing.lastUsedAt = Date.now();
    memoryEntries.delete(workspaceId);
    memoryEntries.set(workspaceId, existing);
    return;
  }

  const key = versionKey(scope, workspaceId, icon.updatedAt, icon.mimeType);
  const activeLoad = inFlight.get(workspaceId);
  if (
    (activeLoad
      && activeLoad.scope === scope
      && activeLoad.updatedAt === icon.updatedAt
      && activeLoad.mimeType === icon.mimeType)
    || failures.has(key)
  ) {
    return;
  }
  abortInFlightForWorkspace(workspaceId);

  const controller = new AbortController();
  const promise = (async () => {
    try {
      const persisted = options.skipPersisted ? null : await readPersistedIcon(scope, workspaceId);
      if (isStaleWorkspaceLoad(scope, workspaceId, icon, controller.signal)) return;

      if (persisted && persisted.updatedAt === icon.updatedAt && persisted.mimeType === icon.mimeType) {
        const shouldTouch = Date.now() - persisted.lastUsedAt > TOUCH_INTERVAL_MS;
        storeLoadedIcon(
          scope,
          workspaceId,
          icon,
          persisted.mimeType,
          persisted.content,
          persisted.etag,
          shouldTouch,
          controller.signal,
        );
        return;
      }

      const previousEntry = memoryEntries.get(workspaceId);
      const previousEtag = persisted?.etag ?? previousEntry?.etag;

      let lastError: Error | undefined;
      const maxAttempts = !options.alreadyRetried && isDocumentVisibleAndOnline() ? 2 : 1;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (isStaleWorkspaceLoad(scope, workspaceId, icon, controller.signal)) return;
        try {
          let result = await fetchIconBytes(workspaceId, icon, controller.signal, previousEtag);
          if (isStaleWorkspaceLoad(scope, workspaceId, icon, controller.signal)) return;

          if (result.status === 304) {
            if (persisted) {
              storeLoadedIcon(
                scope,
                workspaceId,
                icon,
                persisted.mimeType,
                persisted.content,
                result.etag,
                true,
                controller.signal,
              );
              return;
            }
            const currentMemory = memoryEntries.get(workspaceId);
            if (
              previousEntry
              && currentMemory
              && currentMemory.objectUrl === previousEntry.objectUrl
              && previousEntry.etag === previousEtag
              && previousEntry.mimeType === icon.mimeType
            ) {
              const now = Date.now();
              setMemoryEntry({
                ...previousEntry,
                updatedAt: icon.updatedAt,
                etag: result.etag,
                lastUsedAt: now,
              });
              notifyWorkspace(workspaceId);
              return;
            }
            // No local bytes available to satisfy 304; fetch unconditionally once.
            result = await fetchIconBytes(workspaceId, icon, controller.signal);
            if (isStaleWorkspaceLoad(scope, workspaceId, icon, controller.signal)) return;
            if (result.status === 304) {
              throw new Error("Unable to load image (304).");
            }
          }

          storeLoadedIcon(
            scope,
            workspaceId,
            icon,
            result.mimeType,
            result.content,
            result.etag,
            true,
            controller.signal,
          );
          return;
        } catch (error) {
          if (isStaleWorkspaceLoad(scope, workspaceId, icon, controller.signal)) return;
          lastError = error instanceof Error ? error : new Error(String(error));
          if (!isDocumentVisibleAndOnline()) break;
        }
      }

      if (lastError) {
        recordLoadFailure(scope, workspaceId, icon, lastError, controller.signal);
      }
    } finally {
      if (inFlight.get(workspaceId)?.controller === controller) {
        inFlight.delete(workspaceId);
      }
    }
  })();

  inFlight.set(workspaceId, {
    scope,
    updatedAt: icon.updatedAt,
    mimeType: icon.mimeType,
    controller,
    promise,
  });
}

function reportWorkspaceIconImageLoad(
  scope: string,
  workspaceId: string,
  icon: WorkspaceIconMetadata,
  loadedUrl: string,
): void {
  if (isStaleWorkspaceLoad(scope, workspaceId, icon)) return;
  const entry = memoryEntries.get(workspaceId);
  if (!entry || entry.objectUrl !== loadedUrl) return;
  imageErrorRetried.delete(versionKey(scope, workspaceId, icon.updatedAt, icon.mimeType));
}

function reportWorkspaceIconImageError(
  scope: string,
  workspaceId: string,
  icon: WorkspaceIconMetadata,
  failedUrl: string,
): void {
  if (isStaleWorkspaceLoad(scope, workspaceId, icon)) return;
  const entry = memoryEntries.get(workspaceId);
  if (!entry || entry.objectUrl !== failedUrl) return;

  removeMemoryEntry(workspaceId);
  void deletePersistedIcon(scope, workspaceId);

  const key = versionKey(scope, workspaceId, icon.updatedAt, icon.mimeType);
  if (!imageErrorRetried.has(key) && isDocumentVisibleAndOnline()) {
    imageErrorRetried.add(key);
    notifyWorkspace(workspaceId);
    ensureWorkspaceIconLoaded(scope, workspaceId, icon, { skipPersisted: true, alreadyRetried: true });
    return;
  }

  recordLoadFailure(scope, workspaceId, icon, new Error("Unable to load image."));
}

function subscribeWorkspaceIcon(workspaceId: string, listener: () => void): () => void {
  let set = subscribers.get(workspaceId);
  if (!set) {
    set = new Set();
    subscribers.set(workspaceId, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set?.size === 0) {
      subscribers.delete(workspaceId);
      evictMemoryLru();
    }
  };
}

function getWorkspaceIconSnapshot(
  scope: string,
  ready: boolean,
  sessionError: Error | undefined,
  workspaceId: string,
  icon: WorkspaceIconMetadata | undefined,
): WorkspaceIconSnapshot {
  if (!icon) return LOADING_SNAPSHOT;
  if (sessionError) {
    return getSessionErrorSnapshot(sessionError);
  }
  if (!ready || activeScope !== scope) {
    return LOADING_SNAPSHOT;
  }
  const entry = memoryEntries.get(workspaceId);
  if (entry && entry.updatedAt === icon.updatedAt && entry.mimeType === icon.mimeType) {
    return entry.snapshot;
  }
  const failure = failures.get(versionKey(scope, workspaceId, icon.updatedAt, icon.mimeType));
  if (failure) {
    return failure.snapshot;
  }
  return LOADING_SNAPSHOT;
}

export function useWorkspaceIcon(
  workspaceId: string,
  icon: WorkspaceIconMetadata | undefined,
): {
  snapshot: WorkspaceIconSnapshot;
  onImageLoad: (loadedUrl: string) => void;
  onImageError: (failedUrl: string) => void;
} {
  ensureRuntimeSubscribed();
  const runtime = useWebAppRuntime();
  const scope = runtime.scope;
  const generation = runtime.generation;
  const ready = runtime.ready;
  const sessionError = runtime.error;

  const updatedAt = icon?.updatedAt;
  const mimeType = icon?.mimeType;
  const stableIcon = useMemo<WorkspaceIconMetadata | undefined>(
    () => (updatedAt && mimeType ? { updatedAt, mimeType } : undefined),
    [updatedAt, mimeType],
  );

  const subscribe = useCallback(
    (listener: () => void) => subscribeWorkspaceIcon(workspaceId, listener),
    [workspaceId],
  );
  const getSnapshot = useCallback(
    () => getWorkspaceIconSnapshot(scope, ready, sessionError, workspaceId, stableIcon),
    [scope, ready, sessionError, workspaceId, stableIcon],
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    synchronizeRuntimeScope(scope, generation, ready, sessionError);
    if (!stableIcon || !ready || sessionError) return;
    ensureWorkspaceIconLoaded(scope, workspaceId, stableIcon);
  }, [scope, generation, ready, sessionError, workspaceId, stableIcon]);

  const onImageLoad = useCallback(
    (loadedUrl: string) => {
      if (!stableIcon) return;
      reportWorkspaceIconImageLoad(scope, workspaceId, stableIcon, loadedUrl);
    },
    [scope, workspaceId, stableIcon],
  );

  const onImageError = useCallback(
    (failedUrl: string) => {
      if (!stableIcon) return;
      reportWorkspaceIconImageError(scope, workspaceId, stableIcon, failedUrl);
    },
    [scope, workspaceId, stableIcon],
  );

  return { snapshot, onImageLoad, onImageError };
}

/**
 * Remove cached icons for workspaces that were deleted, revoked, or had their icon removed.
 */
export function reconcileWorkspaceIconCache(
  workspaces: readonly Pick<Workspace, "id" | "workspaceIcon">[],
): void {
  ensureRuntimeSubscribed();
  const runtime = getWebAppRuntimeSnapshot();
  if (!runtime.ready || runtime.error) return;
  const scope = runtime.scope;
  const activeIcons = new Map<string, WorkspaceIconMetadata>();
  for (const workspace of workspaces) {
    if (workspace.workspaceIcon) {
      activeIcons.set(workspace.id, workspace.workspaceIcon);
    }
  }

  if (activeScope === scope) {
    for (const [workspaceId, icon] of activeIcons) {
      const desired = latestDesiredVersion.get(workspaceId);
      if (desired && !isSameIconVersion(desired, icon)) {
        latestDesiredVersion.set(workspaceId, icon);
        abortInFlightForWorkspace(workspaceId, { scope, icon });
        clearWorkspaceVersionTracking(scope, workspaceId, icon);
      }
    }
    for (const workspaceId of [...latestDesiredVersion.keys()]) {
      if (!activeIcons.has(workspaceId)) {
        latestDesiredVersion.delete(workspaceId);
        abortInFlightForWorkspace(workspaceId);
        clearWorkspaceVersionTracking(scope, workspaceId);
      }
    }
    for (const [workspaceId] of [...inFlight.entries()]) {
      const current = activeIcons.get(workspaceId);
      abortInFlightForWorkspace(workspaceId, current ? { scope, icon: current } : undefined);
    }
    for (const [workspaceId] of [...memoryEntries.entries()]) {
      if (!activeIcons.has(workspaceId)) {
        removeMemoryEntry(workspaceId);
        notifyWorkspace(workspaceId);
      }
    }
    for (const [key, failure] of [...failures.entries()]) {
      const current = activeIcons.get(failure.workspaceId);
      if (!current || current.updatedAt !== failure.updatedAt || current.mimeType !== failure.mimeType) {
        failures.delete(key);
        imageErrorRetried.delete(key);
        notifyWorkspace(failure.workspaceId);
      }
    }
    if (failures.size === 0) detachRecoveryListeners();
  }

  if (!shouldPersistScope(scope)) return;
  void (async () => {
    try {
      const db = await openIconDatabase();
      if (!db) return;
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const index = store.index(SCOPE_INDEX);
      await new Promise<void>((resolve, reject) => {
        const cursorRequest = index.openCursor(IDBKeyRange.only(scope));
        cursorRequest.onsuccess = () => {
          const cursor = cursorRequest.result;
          if (!cursor) {
            resolve();
            return;
          }
          const value = cursor.value as Partial<PersistedWorkspaceIcon>;
          if (typeof value.workspaceId !== "string" || !activeIcons.has(value.workspaceId)) {
            store.delete(cursor.primaryKey);
          }
          cursor.continue();
        };
        cursorRequest.onerror = () => reject(cursorRequest.error ?? new Error("Cursor failed."));
      });
      await idbTransactionDone(tx);
    } catch {
      // Best-effort cleanup.
    }
  })();
}

/**
 * Clear in-memory and persisted workspace icons for a scope (or all scopes when omitted).
 */
export async function clearWorkspaceIconCache(scope?: string): Promise<void> {
  if (scope === undefined || activeScope === scope) {
    resetMemoryState(true);
  }
  await deletePersistedScope(scope);
}
