import {
  formatGitHubReferenceKey,
  GITHUB_REFERENCE_MAX_BATCH,
  GitHubReferenceQueryItemSchema,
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

interface ChatScopeMeta {
  /** undefined = unknown, null = no single default repo (e.g. multi-git/non-git), string = owner/repo */
  defaultRepository?: string | null;
  defaultRepositoryExpiresAt: number;
  unavailableUntil: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
}

interface ActiveReferenceDemand {
  chatId: string;
  chatScopeKey: string;
  explicitScopeKey: string;
  repository: string | null;
  number: number;
  count: number;
}

interface PendingBatch {
  chatId: string;
  chatScopeKey: string;
  explicitScopeKey: string;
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

export class GitHubReferencesClientStore {
  private readonly cache = new Map<string, CachedClientEntry>();
  private readonly chatMeta = new Map<string, ChatScopeMeta>();
  private readonly activeDemands = new Map<string, Map<string, ActiveReferenceDemand>>();
  private readonly inFlight = new Set<string>();
  private readonly pendingBatches = new Map<string, PendingBatch>();
  private readonly listeners = new Map<string, Set<() => void>>();

  private getOrCreateChatMeta(chatScopeKey: string): ChatScopeMeta {
    let meta = this.chatMeta.get(chatScopeKey);
    if (!meta) {
      meta = {
        defaultRepository: undefined,
        defaultRepositoryExpiresAt: 0,
        unavailableUntil: 0,
        retryTimer: null,
      };
      this.chatMeta.set(chatScopeKey, meta);
    }
    return meta;
  }

  private getKnownDefaultRepository(chatScopeKey: string, now: number): string | null | undefined {
    const meta = this.chatMeta.get(chatScopeKey);
    if (!meta || meta.defaultRepository === undefined) {
      return undefined;
    }
    if (meta.defaultRepositoryExpiresAt <= now) {
      meta.defaultRepository = undefined;
      return undefined;
    }
    return meta.defaultRepository;
  }

  private primaryEntryKey(
    chatScopeKey: string,
    explicitScopeKey: string,
    repository: string | null,
    number: number,
  ): string {
    const refKey = formatGitHubReferenceKey(repository, number);
    return entryKey(repository ? explicitScopeKey : chatScopeKey, refKey);
  }

  private resolveEffectiveKey(
    chatScopeKey: string,
    explicitScopeKey: string,
    repository: string | null,
    number: number,
    now: number,
  ): { primaryKey: string; aliasKey: string | null } {
    const primaryKey = this.primaryEntryKey(chatScopeKey, explicitScopeKey, repository, number);
    const defaultRepo = this.getKnownDefaultRepository(chatScopeKey, now);
    if (!repository && defaultRepo) {
      return {
        primaryKey,
        aliasKey: entryKey(explicitScopeKey, formatGitHubReferenceKey(defaultRepo, number)),
      };
    }
    if (repository && defaultRepo && repository.toLowerCase() === defaultRepo.toLowerCase()) {
      return {
        primaryKey,
        aliasKey: entryKey(chatScopeKey, formatGitHubReferenceKey(null, number)),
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

  private clearCooldownRetry(chatScopeKey: string): void {
    const meta = this.chatMeta.get(chatScopeKey);
    if (meta && meta.retryTimer !== null) {
      clearTimeout(meta.retryTimer);
      meta.retryTimer = null;
    }
  }

  private scheduleCooldownRetry(chatScopeKey: string, now: number): void {
    const meta = this.chatMeta.get(chatScopeKey);
    if (!meta || meta.unavailableUntil <= now) {
      return;
    }
    const demands = this.activeDemands.get(chatScopeKey);
    if (!demands || demands.size === 0) {
      this.clearCooldownRetry(chatScopeKey);
      return;
    }
    if (meta.retryTimer !== null) {
      return;
    }
    const delayMs = Math.max(0, meta.unavailableUntil - now);
    meta.retryTimer = setTimeout(() => {
      meta.retryTimer = null;
      const currentDemands = this.activeDemands.get(chatScopeKey);
      if (!currentDemands || currentDemands.size === 0) {
        return;
      }
      const retryNow = Date.now();
      if (meta.unavailableUntil > retryNow) {
        this.scheduleCooldownRetry(chatScopeKey, retryNow);
        return;
      }
      this.retryActiveDemands(chatScopeKey, retryNow);
    }, delayMs);
  }

  subscribe(
    chatScopeKey: string,
    explicitScopeKey: string,
    repository: string | null,
    number: number,
    listener: () => void,
  ): () => void {
    const key = this.primaryEntryKey(chatScopeKey, explicitScopeKey, repository, number);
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
    chatScopeKey: string,
    explicitScopeKey: string,
    repository: string | null,
    number: number,
  ): GitHubReferenceResolution | null {
    const now = Date.now();
    const { primaryKey, aliasKey } = this.resolveEffectiveKey(
      chatScopeKey,
      explicitScopeKey,
      repository,
      number,
      now,
    );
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
    chatScopeKey: string,
    explicitScopeKey: string,
    repository: string | null,
    number: number,
  ): () => void {
    if (getDemoStorage() !== undefined) {
      return () => {};
    }

    const parsed = GitHubReferenceQueryItemSchema.safeParse(
      repository ? { repository, number } : { number },
    );
    if (!parsed.success) {
      return () => {};
    }
    const validRepository = parsed.data.repository ?? null;
    const validNumber = parsed.data.number;

    const refKey = formatGitHubReferenceKey(validRepository, validNumber);
    let scopeDemands = this.activeDemands.get(chatScopeKey);
    if (!scopeDemands) {
      scopeDemands = new Map();
      this.activeDemands.set(chatScopeKey, scopeDemands);
    }
    const existing = scopeDemands.get(refKey);
    if (existing) {
      existing.count += 1;
    } else {
      scopeDemands.set(refKey, {
        chatId,
        chatScopeKey,
        explicitScopeKey,
        repository: validRepository,
        number: validNumber,
        count: 1,
      });
    }

    const now = Date.now();
    this.enqueueReference(chatId, chatScopeKey, explicitScopeKey, validRepository, validNumber, now);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const currentScopeDemands = this.activeDemands.get(chatScopeKey);
      const demand = currentScopeDemands?.get(refKey);
      if (!currentScopeDemands || !demand) {
        return;
      }
      demand.count -= 1;
      if (demand.count <= 0) {
        currentScopeDemands.delete(refKey);
      }
      if (currentScopeDemands.size === 0) {
        this.activeDemands.delete(chatScopeKey);
        this.clearCooldownRetry(chatScopeKey);
      }
    };
  }

  private enqueueReference(
    chatId: string,
    chatScopeKey: string,
    explicitScopeKey: string,
    repository: string | null,
    number: number,
    now: number,
  ): void {
    if (this.getSnapshot(chatScopeKey, explicitScopeKey, repository, number) !== null) {
      return;
    }

    const meta = this.chatMeta.get(chatScopeKey);
    if (meta && meta.unavailableUntil > now) {
      this.scheduleCooldownRetry(chatScopeKey, now);
      return;
    }

    const knownDefaultRepo = this.getKnownDefaultRepository(chatScopeKey, now);
    if (!repository && knownDefaultRepo === null) {
      return;
    }

    const refKey = formatGitHubReferenceKey(repository, number);
    const fullKey = this.primaryEntryKey(chatScopeKey, explicitScopeKey, repository, number);
    const canonicalFullKey = !repository && knownDefaultRepo
      ? entryKey(explicitScopeKey, formatGitHubReferenceKey(knownDefaultRepo, number))
      : fullKey;

    if (this.inFlight.has(fullKey) || this.inFlight.has(canonicalFullKey)) {
      return;
    }

    let batch = this.pendingBatches.get(chatId);
    if (!batch) {
      batch = {
        chatId,
        chatScopeKey,
        explicitScopeKey,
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
      void this.sendBatch(batch.chatId, batch.chatScopeKey, batch.explicitScopeKey, slice);
    }
  }

  private async sendBatch(
    chatId: string,
    chatScopeKey: string,
    explicitScopeKey: string,
    entries: ReadonlyArray<readonly [string, GitHubReferenceQueryItem]>,
  ): Promise<void> {
    const trackedKeys: string[] = [];
    const references: GitHubReferenceQueryItem[] = [];

    for (const [, item] of entries) {
      const fullKey = this.primaryEntryKey(
        chatScopeKey,
        explicitScopeKey,
        item.repository ?? null,
        item.number,
      );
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
      const meta = this.getOrCreateChatMeta(chatScopeKey);
      if (response.available || response.defaultRepository !== null) {
        meta.defaultRepository = response.defaultRepository;
        meta.defaultRepositoryExpiresAt = now + DEFAULT_REPO_TTL_MS;
      }

      let hasUnavailableResult = !response.available;
      const keysToNotify = new Set<string>();
      for (const [refKey, resolution] of Object.entries(response.results)) {
        if (resolution.status === "unavailable") {
          hasUnavailableResult = true;
          continue;
        }
        const ttl = ttlForClientResolution(resolution);
        if (ttl === null) continue;

        const isBare = refKey.startsWith("#");
        const fullKey = entryKey(isBare ? chatScopeKey : explicitScopeKey, refKey);
        this.setCacheEntry(fullKey, resolution, ttl, now);
        keysToNotify.add(fullKey);

        if (response.defaultRepository) {
          if (isBare) {
            const number = Number(refKey.slice(1));
            if (Number.isSafeInteger(number) && number > 0) {
              const explicitKey = entryKey(
                explicitScopeKey,
                formatGitHubReferenceKey(response.defaultRepository, number),
              );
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
              const bareKey = entryKey(chatScopeKey, formatGitHubReferenceKey(null, number));
              this.setCacheEntry(bareKey, resolution, ttl, now);
              keysToNotify.add(bareKey);
            }
          }
        }
      }

      const failedExplicitKeys = new Set<string>();
      for (const [, item] of entries) {
        if (item.repository) {
          const refKey = formatGitHubReferenceKey(item.repository, item.number);
          const resolution = response.results[refKey];
          if (!resolution || resolution.status === "unavailable") {
            failedExplicitKeys.add(refKey);
          }
        }
      }

      if (hasUnavailableResult) {
        meta.unavailableUntil = Math.max(meta.unavailableUntil, now + UNAVAILABLE_COOLDOWN_MS);
        this.scheduleCooldownRetry(chatScopeKey, now);
        this.schedulePeerExplicitRetries(chatScopeKey, explicitScopeKey, failedExplicitKeys, now);
      } else {
        const wasInCooldown = meta.unavailableUntil > now;
        meta.unavailableUntil = 0;
        this.clearCooldownRetry(chatScopeKey);
        if (wasInCooldown) {
          this.retryActiveDemands(chatScopeKey, now);
        }
      }

      for (const key of keysToNotify) {
        this.notifyKey(key);
      }
    } catch {
      const now = Date.now();
      const meta = this.getOrCreateChatMeta(chatScopeKey);
      meta.unavailableUntil = Math.max(meta.unavailableUntil, now + UNAVAILABLE_COOLDOWN_MS);
      this.scheduleCooldownRetry(chatScopeKey, now);
      const failedExplicitKeys = new Set<string>();
      for (const [, item] of entries) {
        if (item.repository) {
          failedExplicitKeys.add(formatGitHubReferenceKey(item.repository, item.number));
        }
      }
      this.schedulePeerExplicitRetries(chatScopeKey, explicitScopeKey, failedExplicitKeys, now);
    } finally {
      for (const key of trackedKeys) {
        this.inFlight.delete(key);
      }
    }
  }

  private retryActiveDemands(chatScopeKey: string, now: number): void {
    const currentDemands = this.activeDemands.get(chatScopeKey);
    if (!currentDemands || currentDemands.size === 0) {
      return;
    }
    for (const demand of currentDemands.values()) {
      this.enqueueReference(
        demand.chatId,
        demand.chatScopeKey,
        demand.explicitScopeKey,
        demand.repository,
        demand.number,
        now,
      );
    }
  }

  private schedulePeerExplicitRetries(
    sourceChatScopeKey: string,
    explicitScopeKey: string,
    failedExplicitKeys: ReadonlySet<string>,
    now: number,
  ): void {
    if (failedExplicitKeys.size === 0) return;
    for (const [peerChatScopeKey, demands] of this.activeDemands.entries()) {
      if (peerChatScopeKey === sourceChatScopeKey) continue;
      let matched = false;
      for (const refKey of failedExplicitKeys) {
        const demand = demands.get(refKey);
        if (demand && demand.explicitScopeKey === explicitScopeKey) {
          matched = true;
          break;
        }
      }
      if (!matched) continue;
      const peerMeta = this.getOrCreateChatMeta(peerChatScopeKey);
      peerMeta.unavailableUntil = Math.max(peerMeta.unavailableUntil, now + UNAVAILABLE_COOLDOWN_MS);
      this.scheduleCooldownRetry(peerChatScopeKey, now);
    }
  }
}

export const githubReferencesStore = new GitHubReferencesClientStore();
