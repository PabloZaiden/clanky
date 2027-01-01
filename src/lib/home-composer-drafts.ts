import { clientScopedStorageKey, getClientStorageScope } from "@/platform/web/client-session";
import { getDemoStorage } from "@/client-sdk/demo/storage";
import { createLogger } from "@pablozaiden/webapp/web";
import { HARNESS_ADAPTER_IDS, type HarnessAdapter, type ModelConfig } from "@/shared";
import { decodeCollaborationResourceReference } from "../shared/collaboration-reference";

const log = createLogger("homeComposerDrafts");

const HOME_COMPOSER_DRAFT_STORAGE_KEY = "clanky.homeComposerDraft.v1";
const HOME_COMPOSER_DRAFT_VERSION = 1 as const;
const HOME_COMPOSER_DRAFT_DEBOUNCE_MS = 400;

export interface HomeComposerDraftData {
  message: string;
  workspaceId: string | null;
  adapter?: HarnessAdapter | null;
  model?: ModelConfig | null;
  memoryOnly?: boolean;
}

interface StoredHomeComposerDraft {
  version: typeof HOME_COMPOSER_DRAFT_VERSION;
  message: string;
  workspaceId?: string;
  adapter?: HarnessAdapter;
  model?: ModelConfig;
}

export interface HomeComposerDraftPersistence {
  schedule(draft: HomeComposerDraftData): void;
  saveNow(draft: HomeComposerDraftData): void;
  flush(): void;
  captureRevision(): number;
  clear(expectedRevision?: number): boolean;
  onExternalClear(listener: () => void): () => void;
}

// Keep shared-workspace drafts (and their automatic fallbacks) in memory only so reloading discards them and localStorage never stores shared data.
let memoryHomeComposerDraft: { scope: string; draft: HomeComposerDraftData } | null = null;
let draftRevision = 0;
let nextPersistenceOwnerId = 0;
const externalClearListeners = new Set<{ ownerId: number; scope: string; listener: () => void }>();

function normalizeModel(input: ModelConfig | null | undefined): ModelConfig | null {
  if (!input) return null;
  const providerID = input.providerID.trim();
  const modelID = input.modelID.trim();
  if (!providerID || !modelID) return null;
  return {
    providerID,
    modelID,
    variant: typeof input.variant === "string" ? input.variant : "",
  };
}

function normalizeAdapter(input: HarnessAdapter | null | undefined): HarnessAdapter | null {
  if (!input) return null;
  return HARNESS_ADAPTER_IDS.includes(input) ? input : null;
}

function normalizeDraft(input: HomeComposerDraftData): HomeComposerDraftData {
  const workspaceId = input.workspaceId?.trim() ? input.workspaceId.trim() : null;
  const model = workspaceId ? normalizeModel(input.model) : null;
  const adapter = workspaceId && model ? normalizeAdapter(input.adapter) : null;
  const memoryOnly = Boolean(input.memoryOnly) || isSharedWorkspace(workspaceId);
  return {
    message: input.message,
    workspaceId,
    ...(adapter ? { adapter } : {}),
    ...(model ? { model } : {}),
    ...(memoryOnly ? { memoryOnly: true } : {}),
  };
}

function isDraftEmpty(draft: HomeComposerDraftData): boolean {
  return draft.message.trim().length === 0 && draft.workspaceId === null;
}

function isSharedWorkspace(workspaceId: string | null): boolean {
  return workspaceId !== null && Boolean(decodeCollaborationResourceReference(workspaceId));
}

function resolveStorage(): Storage | null {
  if (typeof window === "undefined") {
    return null;
  }

  try {
    return getDemoStorage() ?? window.localStorage;
  } catch (error) {
    log.warn("Home composer draft storage is unavailable", {
      error: String(error),
    });
    return null;
  }
}

function getStorageKey(): string {
  return clientScopedStorageKey(HOME_COMPOSER_DRAFT_STORAGE_KEY);
}

function removeStoredDraft(storage: Storage, storageKey: string): void {
  try {
    storage.removeItem(storageKey);
  } catch (error) {
    log.warn("Failed to clear home composer draft", {
      storageKey,
      error: String(error),
    });
  }
}

function isValidStoredModel(value: unknown): value is ModelConfig {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate["providerID"] === "string"
    && candidate["providerID"].trim().length > 0
    && typeof candidate["modelID"] === "string"
    && candidate["modelID"].trim().length > 0
    && typeof candidate["variant"] === "string"
  );
}

function isStoredHomeComposerDraft(value: unknown): value is StoredHomeComposerDraft {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  if (
    candidate["version"] !== HOME_COMPOSER_DRAFT_VERSION
    || typeof candidate["message"] !== "string"
  ) {
    return false;
  }
  if (
    candidate["workspaceId"] !== undefined
    && (typeof candidate["workspaceId"] !== "string" || candidate["workspaceId"].trim().length === 0)
  ) {
    return false;
  }
  if (
    candidate["adapter"] !== undefined
    && (typeof candidate["adapter"] !== "string" || !HARNESS_ADAPTER_IDS.includes(candidate["adapter"] as HarnessAdapter))
  ) {
    return false;
  }
  if (candidate["model"] !== undefined && !isValidStoredModel(candidate["model"])) {
    return false;
  }
  return true;
}

export function getStoredHomeComposerDraft(): HomeComposerDraftData | null {
  const scope = getClientStorageScope();
  if (memoryHomeComposerDraft?.scope === scope) {
    return { ...memoryHomeComposerDraft.draft };
  }

  const storage = resolveStorage();
  if (!storage) {
    return null;
  }

  const storageKey = getStorageKey();
  let raw: string | null;
  try {
    raw = storage.getItem(storageKey);
  } catch (error) {
    log.warn("Failed to read home composer draft", {
      storageKey,
      error: String(error),
    });
    return null;
  }

  if (!raw) {
    return null;
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isStoredHomeComposerDraft(parsed)) {
      log.warn("Removing invalid home composer draft", { storageKey });
      removeStoredDraft(storage, storageKey);
      return null;
    }

    const normalized = normalizeDraft({
      message: parsed.message,
      workspaceId: parsed.workspaceId ?? null,
      adapter: parsed.adapter ?? null,
      model: parsed.model ?? null,
    });
    if (isSharedWorkspace(normalized.workspaceId) || isDraftEmpty(normalized)) {
      removeStoredDraft(storage, storageKey);
      return null;
    }

    return normalized;
  } catch (error) {
    log.warn("Removing invalid home composer draft", {
      storageKey,
      error: String(error),
    });
    removeStoredDraft(storage, storageKey);
    return null;
  }
}

function persistHomeComposerDraft(normalized: HomeComposerDraftData): void {
  const scope = getClientStorageScope();
  const storage = resolveStorage();

  if (isDraftEmpty(normalized)) {
    if (memoryHomeComposerDraft?.scope === scope) {
      memoryHomeComposerDraft = null;
    }
    if (storage) {
      removeStoredDraft(storage, getStorageKey());
    }
    return;
  }

  if (normalized.memoryOnly) {
    memoryHomeComposerDraft = { scope, draft: normalized };
    if (storage) {
      removeStoredDraft(storage, getStorageKey());
    }
    return;
  }

  if (memoryHomeComposerDraft?.scope === scope) {
    memoryHomeComposerDraft = null;
  }

  if (!storage) {
    return;
  }

  const draft: StoredHomeComposerDraft = {
    version: HOME_COMPOSER_DRAFT_VERSION,
    message: normalized.message,
    ...(normalized.workspaceId ? { workspaceId: normalized.workspaceId } : {}),
    ...(normalized.workspaceId && normalized.adapter ? { adapter: normalized.adapter } : {}),
    ...(normalized.workspaceId && normalized.model ? { model: normalized.model } : {}),
  };

  try {
    storage.setItem(getStorageKey(), JSON.stringify(draft));
  } catch (error) {
    log.warn("Failed to persist home composer draft", {
      storageKey: getStorageKey(),
      error: String(error),
    });
  }
}

function eraseHomeComposerDraft(): void {
  const scope = getClientStorageScope();
  if (memoryHomeComposerDraft?.scope === scope) {
    memoryHomeComposerDraft = null;
  }

  const storage = resolveStorage();
  if (!storage) {
    return;
  }

  removeStoredDraft(storage, getStorageKey());
}

export function saveStoredHomeComposerDraft(input: HomeComposerDraftData): void {
  draftRevision += 1;
  persistHomeComposerDraft(normalizeDraft(input));
}

export function clearStoredHomeComposerDraft(): void {
  draftRevision += 1;
  eraseHomeComposerDraft();
}

export function createHomeComposerDraftPersistence(): HomeComposerDraftPersistence {
  const ownerId = ++nextPersistenceOwnerId;
  const scope = getClientStorageScope();
  let latestDraft: HomeComposerDraftData = { message: "", workspaceId: null };
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
  let dirty = false;

  function cancelScheduledWrite(): void {
    if (timeoutHandle === null) {
      return;
    }
    clearTimeout(timeoutHandle);
    timeoutHandle = null;
  }

  function flush(): void {
    cancelScheduledWrite();
    if (scope !== getClientStorageScope()) return;
    if (!dirty) {
      return;
    }

    dirty = false;
    persistHomeComposerDraft(latestDraft);
  }

  return {
    schedule(draft: HomeComposerDraftData): void {
      if (scope !== getClientStorageScope()) return;
      draftRevision += 1;
      latestDraft = normalizeDraft(draft);
      dirty = true;
      cancelScheduledWrite();
      timeoutHandle = setTimeout(() => {
        timeoutHandle = null;
        flush();
      }, HOME_COMPOSER_DRAFT_DEBOUNCE_MS);
    },
    saveNow(draft: HomeComposerDraftData): void {
      cancelScheduledWrite();
      dirty = false;
      latestDraft = normalizeDraft(draft);
      if (scope !== getClientStorageScope()) return;
      draftRevision += 1;
      persistHomeComposerDraft(latestDraft);
    },
    flush,
    captureRevision(): number {
      flush();
      return draftRevision;
    },
    clear(expectedRevision?: number): boolean {
      if (scope !== getClientStorageScope()) return false;
      if (expectedRevision !== undefined && expectedRevision !== draftRevision) {
        return false;
      }
      cancelScheduledWrite();
      dirty = false;
      latestDraft = { message: "", workspaceId: null };
      draftRevision += 1;
      eraseHomeComposerDraft();
      for (const entry of externalClearListeners) {
        if (entry.ownerId !== ownerId && entry.scope === scope) {
          entry.listener();
        }
      }
      return true;
    },
    onExternalClear(listener: () => void): () => void {
      const entry = { ownerId, scope, listener };
      externalClearListeners.add(entry);
      return () => {
        externalClearListeners.delete(entry);
      };
    },
  };
}
