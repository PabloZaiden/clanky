import {
  formatGitHubReferenceKey,
  GITHUB_REFERENCE_MAX_BATCH,
  type GitHubReferenceQueryItem,
  type GitHubReferenceResolution,
  type ResolveChatGitHubReferencesResponse,
} from "@/contracts/schemas/github-references";
import { getDemoStorage } from "../../client-sdk/demo/storage";
import { apiRequest } from "../../lib/api-client";

const BATCH_DELAY_MS = 60;
const OPEN_TTL_MS = 5 * 60_000;
const SETTLED_TTL_MS = 30 * 60_000;
const NOT_FOUND_TTL_MS = 15 * 60_000;
const UNAVAILABLE_COOLDOWN_MS = 2 * 60_000;
const DEFAULT_REPO_TTL_MS = 5 * 60_000;
const MAX_CLIENT_CACHE_ENTRIES = 1_000;

interface CachedClientEntry {
  resolution: GitHubReferenceResolution;
  expiresAt: number;
}

interface ScopeMeta {
  /** undefined = unknown, null = no single default repo (e.g. multi-git/non-git), string = owner/repo */
  defaultRepository?: string | null;
  defaultRepositoryExpiresAt: number;
  unavailableUntil: number;
}

interface PendingBatch {
  chatId: string;
  scopeKey: string;
  items: Map<string, GitHubReferenceQueryItem>;
  timer: ReturnType<typeof setTimeout> | null;
}

function ttlForClientResolution(resolution: GitHubReferenceResolution): number | null {
  if (resolution.status === "not_found") {
    return NOT_FOUND_TTL_MS;
  }
  if (resolution.status === "found") {
    return resolution.item.state === "open" || resolution.item.state === "draft"
      ? OPEN_TTL_MS
      : SETTLED_TTL_MS;
  }
  return null;
}

function entryKey(scopeKey: string, refKey: string): string {
  return `${scopeKey}\0${refKey}`;
}

class GitHubReferencesClientStore {
  private readonly cache = new Map<string, CachedClientEntry>();
  private readonly scopeMeta = new Map<string, ScopeMeta>();
  private readonly inFlight = new Set<string>();
  private readonly pendingBatches = new Map<string, PendingBatch>();
  private readonly listeners = new Map<string, Set<() => void>>();

  private getOrCreateScopeMeta(scopeKey: string): ScopeMeta {
    let meta = this.scopeMeta.get(scopeKey);
    if (!meta) {
      meta = {
        defaultRepository: undefined,
        defaultRepositoryExpiresAt: 0,
        unavailableUntil: 0,
      };
      this.scopeMeta.set(scopeKey, meta);
    }
    return meta;
  }

  private getKnownDefaultRepository(scopeKey: string, now: number): string | null | undefined {
    const meta = this.scopeMeta.get(scopeKey);
    if (!meta || meta.defaultRepository === undefined) {
      return undefined;
    }
    if (meta.defaultRepositoryExpiresAt <= now) {
      meta.defaultRepository = undefined;
      return undefined;
    }
    return meta.defaultRepository;
  }

  private resolveEffectiveKey(
    scopeKey: string,
    repository: string | null,
    number: number,
    now: number,
  ): { primaryKey: string; aliasKey: string | null } {
    const directRefKey = formatGitHubReferenceKey(repository, number);
    const primaryKey = entryKey(scopeKey, directRefKey);
    const defaultRepo = this.getKnownDefaultRepository(scopeKey, now);
    if (!repository && defaultRepo) {
      return {
        primaryKey,
        aliasKey: entryKey(scopeKey, formatGitHubReferenceKey(defaultRepo, number)),
      };
    }
    if (repository && defaultRepo && repository.toLowerCase() === defaultRepo.toLowerCase()) {
      return {
        primaryKey,
        aliasKey: entryKey(scopeKey, formatGitHubReferenceKey(null, number)),
      };
    }
    return { primaryKey, aliasKey: null };
  }

  private setCacheEntry(key: string, resolution: GitHubReferenceResolution, ttlMs: number, now: number): void {
    if (this.cache.has(key)) {
      this.cache.delete(key);
    }
    this.cache.set(key, { resolution, expiresAt: now + ttlMs });
    while (this.cache.size > MAX_CLIENT_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
  }

  private notifyKey(key: string): void {
    const keyListeners = this.listeners.get(key);
    if (!keyListeners) return;
    for (const listener of keyListeners) {
      listener();
    }
  }

  subscribe(
    scopeKey: string,
    repository: string | null,
    number: number,
    listener: () => void,
  ): () => void {
    const key = entryKey(scopeKey, formatGitHubReferenceKey(repository, number));
    let set = this.listeners.get(key);
    if (!set) {
      set = new Set();
      this.listeners.set(key, set);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.listeners.delete(key);
      }
    };
  }

  getSnapshot(
    scopeKey: string,
    repository: string | null,
    number: number,
  ): GitHubReferenceResolution | null {
    const now = Date.now();
    const { primaryKey, aliasKey } = this.resolveEffectiveKey(scopeKey, repository, number, now);
    const direct = this.cache.get(primaryKey);
    if (direct && direct.expiresAt > now) {
      return direct.resolution;
    }
    if (aliasKey) {
      const aliased = this.cache.get(aliasKey);
      if (aliased && aliased.expiresAt > now) {
        return aliased.resolution;
      }
    }
    return null;
  }

  request(
    chatId: string,
    scopeKey: string,
    repository: string | null,
    number: number,
  ): void {
    if (getDemoStorage() !== undefined) {
      return;
    }

    const now = Date.now();
    if (this.getSnapshot(scopeKey, repository, number) !== null) {
      return;
    }

    const meta = this.scopeMeta.get(scopeKey);
    if (meta && meta.unavailableUntil > now) {
      return;
    }

    const knownDefaultRepo = this.getKnownDefaultRepository(scopeKey, now);
    if (!repository && knownDefaultRepo === null) {
      return;
    }

    const refKey = formatGitHubReferenceKey(repository, number);
    const fullKey = entryKey(scopeKey, refKey);
    const canonicalFullKey = !repository && knownDefaultRepo
      ? entryKey(scopeKey, formatGitHubReferenceKey(knownDefaultRepo, number))
      : fullKey;

    if (this.inFlight.has(fullKey) || this.inFlight.has(canonicalFullKey)) {
      return;
    }

    let batch = this.pendingBatches.get(chatId);
    if (!batch) {
      batch = {
        chatId,
        scopeKey,
        items: new Map(),
        timer: null,
      };
      this.pendingBatches.set(chatId, batch);
    }

    if (batch.items.has(refKey)) {
      return;
    }

    batch.items.set(refKey, repository ? { repository, number } : { number });

    if (batch.items.size >= GITHUB_REFERENCE_MAX_BATCH) {
      if (batch.timer !== null) {
        clearTimeout(batch.timer);
        batch.timer = null;
      }
      this.flushChatBatch(chatId);
      return;
    }

    if (batch.timer === null) {
      batch.timer = setTimeout(() => {
        this.flushChatBatch(chatId);
      }, BATCH_DELAY_MS);
    }
  }

  private flushChatBatch(chatId: string): void {
    const batch = this.pendingBatches.get(chatId);
    if (!batch) return;
    if (batch.timer !== null) {
      clearTimeout(batch.timer);
      batch.timer = null;
    }
    this.pendingBatches.delete(chatId);

    const allEntries = [...batch.items.entries()];
    if (allEntries.length === 0) return;

    for (let index = 0; index < allEntries.length; index += GITHUB_REFERENCE_MAX_BATCH) {
      const slice = allEntries.slice(index, index + GITHUB_REFERENCE_MAX_BATCH);
      void this.sendBatch(batch.chatId, batch.scopeKey, slice);
    }
  }

  private async sendBatch(
    chatId: string,
    scopeKey: string,
    entries: ReadonlyArray<readonly [string, GitHubReferenceQueryItem]>,
  ): Promise<void> {
    const trackedKeys: string[] = [];
    const references: GitHubReferenceQueryItem[] = [];

    for (const [refKey, item] of entries) {
      const fullKey = entryKey(scopeKey, refKey);
      if (this.inFlight.has(fullKey)) {
        continue;
      }
      this.inFlight.add(fullKey);
      trackedKeys.push(fullKey);
      references.push(item);
    }

    if (references.length === 0) {
      return;
    }

    try {
      const response = await apiRequest<ResolveChatGitHubReferencesResponse>(
        `/api/chats/${encodeURIComponent(chatId)}/github-references`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ references }),
          action: "Resolve GitHub references",
          fallbackMessage: "Failed to resolve GitHub references",
        },
      );

      const now = Date.now();
      const meta = this.getOrCreateScopeMeta(scopeKey);
      meta.defaultRepository = response.defaultRepository;
      meta.defaultRepositoryExpiresAt = now + DEFAULT_REPO_TTL_MS;
      if (!response.available) {
        meta.unavailableUntil = now + UNAVAILABLE_COOLDOWN_MS;
      } else {
        meta.unavailableUntil = 0;
      }

      const keysToNotify = new Set<string>();
      for (const [refKey, resolution] of Object.entries(response.results)) {
        const ttl = ttlForClientResolution(resolution);
        if (ttl === null) continue;

        const fullKey = entryKey(scopeKey, refKey);
        this.setCacheEntry(fullKey, resolution, ttl, now);
        keysToNotify.add(fullKey);

        if (response.defaultRepository) {
          if (refKey.startsWith("#")) {
            const number = Number(refKey.slice(1));
            if (Number.isSafeInteger(number) && number > 0) {
              const explicitKey = entryKey(scopeKey, formatGitHubReferenceKey(response.defaultRepository, number));
              this.setCacheEntry(explicitKey, resolution, ttl, now);
              keysToNotify.add(explicitKey);
            }
          } else {
            const hashIndex = refKey.lastIndexOf("#");
            const repoPart = hashIndex > 0 ? refKey.slice(0, hashIndex) : "";
            const number = hashIndex > 0 ? Number(refKey.slice(hashIndex + 1)) : 0;
            if (
              repoPart.toLowerCase() === response.defaultRepository.toLowerCase()
              && Number.isSafeInteger(number)
              && number > 0
            ) {
              const bareKey = entryKey(scopeKey, formatGitHubReferenceKey(null, number));
              this.setCacheEntry(bareKey, resolution, ttl, now);
              keysToNotify.add(bareKey);
            }
          }
        }
      }

      for (const key of keysToNotify) {
        this.notifyKey(key);
      }
    } catch {
      const meta = this.getOrCreateScopeMeta(scopeKey);
      meta.unavailableUntil = Date.now() + UNAVAILABLE_COOLDOWN_MS;
    } finally {
      for (const key of trackedKeys) {
        this.inFlight.delete(key);
      }
    }
  }
}

export const githubReferencesStore = new GitHubReferencesClientStore();
