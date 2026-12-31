import {
  formatGitHubReferenceKey,
  GITHUB_REFERENCE_MAX_BATCH,
  GitHubReferenceQueryItemSchema,
  isGitHubReferenceStateActive,
  type GitHubReferenceQueryItem,
  type GitHubReferenceQueryKind,
  type GitHubReferenceResolution,
  type ResolveChatGitHubReferencesResponse,
} from "@/contracts/schemas/github-references";
import { getDemoStorage } from "../../client-sdk/demo/storage";
import { apiRequest } from "../../lib/api-client";

const BATCH_DELAY_MS = 60;
const ACTIVE_RUN_TTL_MS = 45_000;
const COMPLETED_RUN_TTL_MS = 60 * 60_000;
const OPEN_TTL_MS = 5 * 60_000;
const SETTLED_TTL_MS = 30 * 60_000;
const NOT_FOUND_TTL_MS = 15 * 60_000;
const UNAVAILABLE_COOLDOWN_MS = 2 * 60_000;
const DEFAULT_REPO_TTL_MS = 5 * 60_000;
const MIN_PERIODIC_DELAY_MS = 1_000;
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
  kind: GitHubReferenceQueryKind;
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
    if (resolution.item.kind === "run") {
      return isGitHubReferenceStateActive(resolution.item.state)
        ? ACTIVE_RUN_TTL_MS
        : COMPLETED_RUN_TTL_MS;
    }
    return isGitHubReferenceStateActive(resolution.item.state)
      ? OPEN_TTL_MS
      : SETTLED_TTL_MS;
  }
  return null;
}

function scopedEntryKey(scopeKey: string, refKey: string): string {
  return `${scopeKey}\0${refKey}`;
}

function globalListenerKey(refKey: string): string {
  return `global\0${refKey}`;
}

function bareListenerKey(chatScopeKey: string, refKey: string): string {
  return `bare\0${chatScopeKey}\0${refKey}`;
}

function isDocumentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

function parseExplicitRefKey(refKey: string): { kind: GitHubReferenceQueryKind; repository: string; number: number } | null {
  const runMarker = refKey.lastIndexOf("#run:");
  if (runMarker > 0) {
    const repository = refKey.slice(0, runMarker);
    const number = Number(refKey.slice(runMarker + 5));
    if (repository && Number.isSafeInteger(number) && number > 0) {
      return { kind: "run", repository, number };
    }
    return null;
  }
  const hashIndex = refKey.lastIndexOf("#");
  if (hashIndex > 0) {
    const repository = refKey.slice(0, hashIndex);
    const number = Number(refKey.slice(hashIndex + 1));
    if (repository && Number.isSafeInteger(number) && number > 0) {
      return { kind: "issue_or_pr", repository, number };
    }
  }
  return null;
}

export class GitHubReferencesClientStore {
  /** Instance-wide shared cache for positive (`found`) explicit references across all chats/workspaces. */
  private readonly foundCache = new Map<string, CachedClientEntry>();
  /** Scoped cache for bare `#123` references and negative (`not_found`) lookups. */
  private readonly scopedCache = new Map<string, CachedClientEntry>();
  private readonly chatMeta = new Map<string, ChatScopeMeta>();
  private readonly activeDemands = new Map<string, Map<string, ActiveReferenceDemand>>();
  private readonly inFlight = new Set<string>();
  private readonly pendingBatches = new Map<string, PendingBatch>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private periodicTimer: ReturnType<typeof setTimeout> | null = null;
  private visibilityBound = false;

  private ensureVisibilityListeners(): void {
    if (this.visibilityBound || typeof document === "undefined") {
      return;
    }
    this.visibilityBound = true;
    const onForeground = () => {
      if (!isDocumentVisible()) {
        this.clearPeriodicTimer();
        return;
      }
      this.revalidateStaleDemands(true);
      this.schedulePeriodicRefresh();
    };
    document.addEventListener("visibilitychange", onForeground);
    if (typeof window !== "undefined") {
      window.addEventListener("focus", onForeground);
    }
  }

  private clearPeriodicTimer(): void {
    if (this.periodicTimer !== null) {
      clearTimeout(this.periodicTimer);
      this.periodicTimer = null;
    }
  }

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

  private listenerKeyFor(
    chatScopeKey: string,
    repository: string | null,
    number: number,
    kind: GitHubReferenceQueryKind,
  ): string {
    const refKey = formatGitHubReferenceKey(repository, number, kind);
    return repository ? globalListenerKey(refKey) : bareListenerKey(chatScopeKey, refKey);
  }

  private inFlightKeyFor(
    chatScopeKey: string,
    repository: string | null,
    number: number,
    kind: GitHubReferenceQueryKind,
    now: number,
  ): string {
    if (repository) {
      return globalListenerKey(formatGitHubReferenceKey(repository, number, kind));
    }
    const defaultRepo = kind === "issue_or_pr" ? this.getKnownDefaultRepository(chatScopeKey, now) : undefined;
    if (defaultRepo) {
      return globalListenerKey(formatGitHubReferenceKey(defaultRepo, number, "issue_or_pr"));
    }
    return bareListenerKey(chatScopeKey, formatGitHubReferenceKey(null, number, kind));
  }

  private setBoundedMapEntry(
    map: Map<string, CachedClientEntry>,
    key: string,
    resolution: GitHubReferenceResolution,
    ttlMs: number,
    now: number,
  ): void {
    if (map.has(key)) {
      map.delete(key);
    }
    map.set(key, { resolution, expiresAt: now + ttlMs });
    while (map.size > MAX_CLIENT_CACHE_ENTRIES) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  }

  private lookupCacheEntry(
    chatScopeKey: string,
    explicitScopeKey: string,
    repository: string | null,
    number: number,
    kind: GitHubReferenceQueryKind,
    now: number,
  ): CachedClientEntry | null {
    const refKey = formatGitHubReferenceKey(repository, number, kind);
    if (repository) {
      const found = this.foundCache.get(refKey);
      if (found) {
        return found;
      }
      const scoped = this.scopedCache.get(scopedEntryKey(explicitScopeKey, refKey));
      if (scoped && (scoped.resolution.status === "found" || scoped.expiresAt > now)) {
        return scoped;
      }
      return null;
    }

    const bare = this.scopedCache.get(scopedEntryKey(chatScopeKey, refKey));
    if (bare && (bare.resolution.status === "found" || bare.expiresAt > now)) {
      return bare;
    }
    const defaultRepo = kind === "issue_or_pr" ? this.getKnownDefaultRepository(chatScopeKey, now) : undefined;
    if (defaultRepo) {
      const explicitFound = this.foundCache.get(formatGitHubReferenceKey(defaultRepo, number, "issue_or_pr"));
      if (explicitFound) {
        return explicitFound;
      }
    }
    return null;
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
      if (isDocumentVisible()) {
        this.retryActiveDemands(chatScopeKey, retryNow);
      }
    }, delayMs);
  }

  private schedulePeriodicRefresh(): void {
    this.clearPeriodicTimer();
    if (!isDocumentVisible() || this.activeDemands.size === 0) {
      return;
    }

    const now = Date.now();
    let earliestDueAt = Number.POSITIVE_INFINITY;

    for (const [chatScopeKey, scopeDemands] of this.activeDemands.entries()) {
      const meta = this.chatMeta.get(chatScopeKey);
      if (meta && meta.unavailableUntil > now) {
        continue;
      }
      for (const demand of scopeDemands.values()) {
        const cached = this.lookupCacheEntry(
          demand.chatScopeKey,
          demand.explicitScopeKey,
          demand.repository,
          demand.number,
          demand.kind,
          now,
        );
        // Only auto-refresh active items (open/draft PRs & issues, queued/in-progress runs).
        if (!cached || cached.resolution.status !== "found") {
          continue;
        }
        if (!isGitHubReferenceStateActive(cached.resolution.item.state)) {
          continue;
        }
        if (cached.expiresAt < earliestDueAt) {
          earliestDueAt = cached.expiresAt;
        }
      }
    }

    if (!Number.isFinite(earliestDueAt)) {
      return;
    }

    const delayMs = Math.max(MIN_PERIODIC_DELAY_MS, earliestDueAt - now);
    this.periodicTimer = setTimeout(() => {
      this.periodicTimer = null;
      if (!isDocumentVisible()) {
        return;
      }
      this.revalidateStaleDemands(false);
      this.schedulePeriodicRefresh();
    }, delayMs);
  }

  private revalidateStaleDemands(includeSettledExpired: boolean): void {
    const now = Date.now();
    for (const scopeDemands of this.activeDemands.values()) {
      for (const demand of scopeDemands.values()) {
        const cached = this.lookupCacheEntry(
          demand.chatScopeKey,
          demand.explicitScopeKey,
          demand.repository,
          demand.number,
          demand.kind,
          now,
        );
        if (cached && cached.expiresAt > now) {
          continue;
        }
        if (
          !includeSettledExpired
          && cached?.resolution.status === "found"
          && !isGitHubReferenceStateActive(cached.resolution.item.state)
        ) {
          continue;
        }
        this.enqueueReference(
          demand.chatId,
          demand.chatScopeKey,
          demand.explicitScopeKey,
          demand.repository,
          demand.number,
          demand.kind,
          now,
        );
      }
    }
  }

  subscribe(
    chatScopeKey: string,
    _explicitScopeKey: string,
    repository: string | null,
    number: number,
    listener: () => void,
    kind: GitHubReferenceQueryKind = "issue_or_pr",
  ): () => void {
    const key = this.listenerKeyFor(chatScopeKey, repository, number, kind);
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
    kind: GitHubReferenceQueryKind = "issue_or_pr",
  ): GitHubReferenceResolution | null {
    const cached = this.lookupCacheEntry(
      chatScopeKey,
      explicitScopeKey,
      repository,
      number,
      kind,
      Date.now(),
    );
    return cached?.resolution ?? null;
  }

  request(
    chatId: string,
    chatScopeKey: string,
    explicitScopeKey: string,
    repository: string | null,
    number: number,
    kind: GitHubReferenceQueryKind = "issue_or_pr",
  ): () => void {
    if (getDemoStorage() !== undefined) {
      return () => {};
    }

    const parsed = GitHubReferenceQueryItemSchema.safeParse(
      kind === "run"
        ? { kind: "run", repository, number }
        : (repository ? { repository, number } : { number }),
    );
    if (!parsed.success) {
      return () => {};
    }
    const validKind: GitHubReferenceQueryKind = parsed.data.kind ?? "issue_or_pr";
    const validRepository = parsed.data.repository ?? null;
    const validNumber = parsed.data.number;

    this.ensureVisibilityListeners();

    const refKey = formatGitHubReferenceKey(validRepository, validNumber, validKind);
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
        kind: validKind,
        repository: validRepository,
        number: validNumber,
        count: 1,
      });
    }

    const now = Date.now();
    this.enqueueReference(chatId, chatScopeKey, explicitScopeKey, validRepository, validNumber, validKind, now);
    this.schedulePeriodicRefresh();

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
      this.schedulePeriodicRefresh();
    };
  }

  /** Force-refresh all currently mounted GitHub references in a chat (e.g. from Chat Info). */
  async refreshChat(chatId: string): Promise<void> {
    if (getDemoStorage() !== undefined) {
      return;
    }
    const chatScopeKey = `chat:${chatId}`;
    const scopeDemands = this.activeDemands.get(chatScopeKey);
    if (!scopeDemands || scopeDemands.size === 0) {
      return;
    }

    const meta = this.getOrCreateChatMeta(chatScopeKey);
    meta.unavailableUntil = 0;
    this.clearCooldownRetry(chatScopeKey);

    const pending = this.pendingBatches.get(chatId);
    if (pending) {
      if (pending.timer !== null) {
        clearTimeout(pending.timer);
      }
      this.pendingBatches.delete(chatId);
    }

    const entries: Array<readonly [string, GitHubReferenceQueryItem]> = [];
    let explicitScopeKey = chatScopeKey;
    for (const [refKey, demand] of scopeDemands.entries()) {
      explicitScopeKey = demand.explicitScopeKey;
      entries.push([
        refKey,
        demand.kind === "run"
          ? { kind: "run", repository: demand.repository, number: demand.number }
          : (demand.repository ? { repository: demand.repository, number: demand.number } : { number: demand.number }),
      ]);
    }

    const sends: Array<Promise<void>> = [];
    for (let index = 0; index < entries.length; index += GITHUB_REFERENCE_MAX_BATCH) {
      const slice = entries.slice(index, index + GITHUB_REFERENCE_MAX_BATCH);
      sends.push(this.sendBatch(chatId, chatScopeKey, explicitScopeKey, slice, true));
    }
    await Promise.all(sends);
    this.schedulePeriodicRefresh();
  }

  private enqueueReference(
    chatId: string,
    chatScopeKey: string,
    explicitScopeKey: string,
    repository: string | null,
    number: number,
    kind: GitHubReferenceQueryKind,
    now: number,
  ): void {
    const cached = this.lookupCacheEntry(chatScopeKey, explicitScopeKey, repository, number, kind, now);
    if (cached && cached.expiresAt > now) {
      return;
    }

    const meta = this.chatMeta.get(chatScopeKey);
    if (meta && meta.unavailableUntil > now) {
      this.scheduleCooldownRetry(chatScopeKey, now);
      return;
    }

    const knownDefaultRepo = kind === "issue_or_pr" ? this.getKnownDefaultRepository(chatScopeKey, now) : undefined;
    if (!repository && knownDefaultRepo === null) {
      return;
    }

    const flightKey = this.inFlightKeyFor(chatScopeKey, repository, number, kind, now);
    if (this.inFlight.has(flightKey)) {
      return;
    }

    const refKey = formatGitHubReferenceKey(repository, number, kind);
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

    const item: GitHubReferenceQueryItem = kind === "run"
      ? { kind: "run", repository, number }
      : (repository ? { repository, number } : { number });
    batch.items.set(refKey, item);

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
      void this.sendBatch(batch.chatId, batch.chatScopeKey, batch.explicitScopeKey, slice, false);
    }
  }

  private async sendBatch(
    chatId: string,
    chatScopeKey: string,
    explicitScopeKey: string,
    entries: ReadonlyArray<readonly [string, GitHubReferenceQueryItem]>,
    forceRefresh: boolean,
  ): Promise<void> {
    const nowBefore = Date.now();
    const trackedKeys: string[] = [];
    const references: GitHubReferenceQueryItem[] = [];

    for (const [, item] of entries) {
      const kind: GitHubReferenceQueryKind = item.kind ?? "issue_or_pr";
      const flightKey = this.inFlightKeyFor(
        chatScopeKey,
        item.repository ?? null,
        item.number,
        kind,
        nowBefore,
      );
      if (this.inFlight.has(flightKey)) {
        continue;
      }
      this.inFlight.add(flightKey);
      trackedKeys.push(flightKey);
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
          body: JSON.stringify(forceRefresh ? { references, forceRefresh: true } : { references }),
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
        if (resolution.status === "found") {
          const itemKind: GitHubReferenceQueryKind = resolution.item.kind === "run" ? "run" : "issue_or_pr";
          const canonicalExplicitKey = formatGitHubReferenceKey(resolution.item.repository, resolution.item.number, itemKind);
          this.setBoundedMapEntry(this.foundCache, canonicalExplicitKey, resolution, ttl, now);
          keysToNotify.add(globalListenerKey(canonicalExplicitKey));

          if (!isBare && refKey !== canonicalExplicitKey) {
            this.setBoundedMapEntry(this.foundCache, refKey, resolution, ttl, now);
            keysToNotify.add(globalListenerKey(refKey));
          }

          if (isBare) {
            this.setBoundedMapEntry(this.scopedCache, scopedEntryKey(chatScopeKey, refKey), resolution, ttl, now);
            keysToNotify.add(bareListenerKey(chatScopeKey, refKey));
          }

          if (itemKind === "issue_or_pr") {
            const bareRefKey = formatGitHubReferenceKey(null, resolution.item.number, "issue_or_pr");
            const canonicalRepoLower = resolution.item.repository.toLowerCase();
            for (const [otherChatScopeKey, otherMeta] of this.chatMeta.entries()) {
              if (otherMeta.defaultRepository?.toLowerCase() === canonicalRepoLower) {
                this.setBoundedMapEntry(
                  this.scopedCache,
                  scopedEntryKey(otherChatScopeKey, bareRefKey),
                  resolution,
                  ttl,
                  now,
                );
                keysToNotify.add(bareListenerKey(otherChatScopeKey, bareRefKey));
              }
            }
          }
        } else {
          // not_found stays scoped to avoid poisoning other workspaces/hosts.
          const targetScope = isBare ? chatScopeKey : explicitScopeKey;
          this.setBoundedMapEntry(this.scopedCache, scopedEntryKey(targetScope, refKey), resolution, ttl, now);
          keysToNotify.add(isBare ? bareListenerKey(chatScopeKey, refKey) : globalListenerKey(refKey));

          const parsedExplicit = !isBare ? parseExplicitRefKey(refKey) : null;
          if (
            parsedExplicit
            && parsedExplicit.kind === "issue_or_pr"
            && response.defaultRepository
            && parsedExplicit.repository.toLowerCase() === response.defaultRepository.toLowerCase()
          ) {
            const bareRefKey = formatGitHubReferenceKey(null, parsedExplicit.number, "issue_or_pr");
            this.setBoundedMapEntry(this.scopedCache, scopedEntryKey(chatScopeKey, bareRefKey), resolution, ttl, now);
            keysToNotify.add(bareListenerKey(chatScopeKey, bareRefKey));
          }
        }
      }

      const failedExplicitKeys = new Set<string>();
      for (const [, item] of entries) {
        if (item.repository) {
          const refKey = formatGitHubReferenceKey(item.repository, item.number, item.kind ?? "issue_or_pr");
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
      this.schedulePeriodicRefresh();
    } catch {
      const now = Date.now();
      const meta = this.getOrCreateChatMeta(chatScopeKey);
      meta.unavailableUntil = Math.max(meta.unavailableUntil, now + UNAVAILABLE_COOLDOWN_MS);
      this.scheduleCooldownRetry(chatScopeKey, now);
      const failedExplicitKeys = new Set<string>();
      for (const [, item] of entries) {
        if (item.repository) {
          failedExplicitKeys.add(formatGitHubReferenceKey(item.repository, item.number, item.kind ?? "issue_or_pr"));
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
        demand.kind,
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
