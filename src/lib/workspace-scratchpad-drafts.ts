import { clientScopedStorageKey, getClientStorageScope } from "@/platform/web/client-session";
import { getDemoStorage } from "@/client-sdk/demo/storage";
import { createLogger } from "@pablozaiden/webapp/web";
import { decodeCollaborationResourceReference } from "../shared/collaboration-reference";

const log = createLogger("workspaceScratchpadDrafts");

const WORKSPACE_SCRATCHPAD_DRAFT_STORAGE_PREFIX = "clanky.workspaceScratchpadDraft.v1.";
const WORKSPACE_SCRATCHPAD_DRAFT_VERSION = 1 as const;
const WORKSPACE_SCRATCHPAD_DRAFT_DEBOUNCE_MS = 400;

interface StoredWorkspaceScratchpadDraft {
  version: typeof WORKSPACE_SCRATCHPAD_DRAFT_VERSION;
  content: string;
}

export interface WorkspaceScratchpadDraftPersistence {
  schedule(content: string): void;
  flush(): void;
  clear(): void;
}

function resolveStorage(): Storage | null {
  if (typeof window === "undefined") {
    return null;
  }

  try {
    return getDemoStorage() ?? window.localStorage;
  } catch (error) {
    log.warn("Workspace Scratchpad draft storage is unavailable", {
      error: String(error),
    });
    return null;
  }
}

function getStorageKey(workspaceId: string): string {
  return clientScopedStorageKey(`${WORKSPACE_SCRATCHPAD_DRAFT_STORAGE_PREFIX}${encodeURIComponent(workspaceId)}`);
}

function isStoredWorkspaceScratchpadDraft(
  value: unknown,
): value is StoredWorkspaceScratchpadDraft {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  return candidate["version"] === WORKSPACE_SCRATCHPAD_DRAFT_VERSION
    && typeof candidate["content"] === "string";
}

function removeStoredDraft(storage: Storage, storageKey: string): void {
  try {
    storage.removeItem(storageKey);
  } catch (error) {
    log.warn("Failed to clear workspace Scratchpad draft", {
      storageKey,
      error: String(error),
    });
  }
}

export function getStoredWorkspaceScratchpadDraft(workspaceId: string): string | null {
  if (!workspaceId.trim()) {
    return null;
  }
  if (decodeCollaborationResourceReference(workspaceId)) {
    clearStoredWorkspaceScratchpadDraft(workspaceId);
    return null;
  }

  const storage = resolveStorage();
  if (!storage) {
    return null;
  }

  const storageKey = getStorageKey(workspaceId);
  let raw: string | null;
  try {
    raw = storage.getItem(storageKey);
  } catch (error) {
    log.warn("Failed to read workspace Scratchpad draft", {
      storageKey,
      error: String(error),
    });
    return null;
  }

  if (raw === null) {
    return null;
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isStoredWorkspaceScratchpadDraft(parsed)) {
      log.warn("Removing invalid workspace Scratchpad draft", { storageKey });
      removeStoredDraft(storage, storageKey);
      return null;
    }
    return parsed.content;
  } catch (error) {
    log.warn("Removing invalid workspace Scratchpad draft", {
      storageKey,
      error: String(error),
    });
    removeStoredDraft(storage, storageKey);
    return null;
  }
}

function saveStoredWorkspaceScratchpadDraft(workspaceId: string, content: string): void {
  if (!workspaceId.trim()) {
    return;
  }
  if (decodeCollaborationResourceReference(workspaceId)) {
    clearStoredWorkspaceScratchpadDraft(workspaceId);
    return;
  }

  const storage = resolveStorage();
  if (!storage) {
    return;
  }

  const draft: StoredWorkspaceScratchpadDraft = {
    version: WORKSPACE_SCRATCHPAD_DRAFT_VERSION,
    content,
  };

  try {
    storage.setItem(getStorageKey(workspaceId), JSON.stringify(draft));
  } catch (error) {
    log.warn("Failed to persist workspace Scratchpad draft", {
      workspaceId,
      error: String(error),
    });
  }
}

function clearStoredWorkspaceScratchpadDraft(workspaceId: string): void {
  if (!workspaceId.trim()) {
    return;
  }

  const storage = resolveStorage();
  if (!storage) {
    return;
  }

  removeStoredDraft(storage, getStorageKey(workspaceId));
}

export function createWorkspaceScratchpadDraftPersistence(
  workspaceId: string,
): WorkspaceScratchpadDraftPersistence {
  const scope = getClientStorageScope();
  let latestContent = "";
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
    saveStoredWorkspaceScratchpadDraft(workspaceId, latestContent);
  }

  return {
    schedule(content: string): void {
      latestContent = content;
      dirty = true;
      cancelScheduledWrite();
      timeoutHandle = setTimeout(() => {
        timeoutHandle = null;
        flush();
      }, WORKSPACE_SCRATCHPAD_DRAFT_DEBOUNCE_MS);
    },
    flush,
    clear(): void {
      cancelScheduledWrite();
      dirty = false;
      latestContent = "";
      clearStoredWorkspaceScratchpadDraft(workspaceId);
    },
  };
}
