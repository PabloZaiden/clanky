import {
  formatGitHubReferenceKey,
  GITHUB_REFERENCE_MAX_BATCH,
  GitHubReferenceQueryItemSchema,
  isGitHubReferenceStateActive,
  isValidGitHubRepositorySlug,
  type GitHubReferenceQueryItem,
  type GitHubReferenceQueryKind,
  type GitHubReferenceResolution,
  type GitHubReferenceState,
  type ResolveChatGitHubReferencesResponse,
} from "@/contracts/schemas/github-references";
import type { ChatPullRequest } from "@/shared/chat";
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
  seq: number;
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

function parseGitHubPullRequestRepository(pr: ChatPullRequest): string | null {
  try {
    const parsed = new URL(pr.url);
    const hostname = parsed.hostname.toLowerCase();
    if (
      (parsed.protocol !== "https:" && parsed.protocol !== "http:")
      || (hostname !== "github.com" && hostname !== "www.github.com")
    ) {
      return null;
    }
    const segments = parsed.pathname.split("/").filter(Boolean);
    if (segments.length !== 4 || segments[2]?.toLowerCase() !== "pull") {
      return null;
    }
    const parsedNumber = Number(segments[3]);
    if (!Number.isSafeInteger(parsedNumber) || parsedNumber !== pr.number) {
      return null;
    }
    const repository = `${segments[0]}/${segments[1]}`;
    return isValidGitHubRepositorySlug(repository) ? repository : null;
  } catch {
    return null;
  }
}

function shouldTransitionPullRequestState(
  current: GitHubReferenceState,
  next: ChatPullRequest["state"],
): boolean {
  if (current === next) return false;
  // Merged is terminal on GitHub; never downgrade it from an older snapshot.
  if (current === "merged") return false;
  // ChatPullRequest collapses draft into "open"; preserve the richer draft state.
  if (current === "draft" && next === "open") return false;
  return true;
}

export class GitHubReferencesClientStore {
  /** Instance-wide shared cache for positive (`found`) explicit references across all chats/workspaces. */
  private readonly foundCache = new Map<string, CachedClientEntry>();
  /** Scoped cache for bare `#123` references and negative (`not_found`) lookups. */
  private readonly scopedCache = new Map<string, CachedClientEntry>();
  /** Authoritative PR state generations synced from sidebar / repository-context snapshots. */
  private readonly syncedPrStates = new Map<string, { state: ChatPullRequest["state"]; seq: number }>();
  private readonly chatMeta = new Map<string, ChatScopeMeta>();
  private readonly activeDemands = new Map<string, Map<string, ActiveReferenceDemand>>();
  private readonly inFlight = new Set<string>();
  private readonly pendingBatches = new Map<string, PendingBatch>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private periodicTimer: ReturnType<typeof setTimeout> | null = null;
  private visibilityBound = false;
  private cacheSeq = 0;
  private prSyncSeq = 0;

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
  ): string {
    return `${chatScopeKey}\0${formatGitHubReferenceKey(repository, number, kind)}`;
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
    map.set(key, { resolution, expiresAt: now + ttlMs, seq: ++this.cacheSeq });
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
      const scoped = this.scopedCache.get(scopedEntryKey(explicitScopeKey, refKey));
      if (scoped && scoped.resolution.status === "not_found" && (!found || scoped.seq >= found.seq)) {
        return scoped.expiresAt > now ? scoped : null;
      }
      if (found) {
        return found;
      }
      if (scoped && (scoped.resolution.status === "found" || scoped.expiresAt > now)) {
        return scoped;
      }
      return null;
    }

    const bare = this.scopedCache.get(scopedEntryKey(chatScopeKey, refKey));
    const defaultRepo = kind === "issue_or_pr" ? this.getKnownDefaultRepository(chatScopeKey, now) : undefined;
    const explicitFound = defaultRepo
      ? this.foundCache.get(formatGitHubReferenceKey(defaultRepo, number, "issue_or_pr"))
      : undefined;
    if (bare && bare.resolution.status === "not_found" && (!explicitFound || bare.seq >= explicitFound.seq)) {
      return bare.expiresAt > now ? bare : null;
    }
    if (bare && bare.resolution.status === "found" && (!explicitFound || bare.seq >= explicitFound.seq)) {
      return bare;
    }
    if (explicitFound) {
      return explicitFound;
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

  private recordSyncedPullRequestState(
    explicitRefKey: string,
    state: ChatPullRequest["state"],
  ): void {
    const existing = this.syncedPrStates.get(explicitRefKey);
    const effectiveState = existing?.state === "merged" ? "merged" : state;
    if (existing) {
      this.syncedPrStates.delete(explicitRefKey);
    }
    this.syncedPrStates.set(explicitRefKey, { state: effectiveState, seq: ++this.prSyncSeq });
    while (this.syncedPrStates.size > MAX_CLIENT_CACHE_ENTRIES) {
      const oldestKey = this.syncedPrStates.keys().next().value;
      if (oldestKey === undefined) break;
      this.syncedPrStates.delete(oldestKey);
    }
  }

  private reconcilePullRequestResolution(
    resolution: Extract<GitHubReferenceResolution, { status: "found" }>,
    canonicalExplicitKey: string,
    syncSeqBeforeRequest: number,
  ): Extract<GitHubReferenceResolution, { status: "found" }> {
    if (resolution.item.kind !== "pr") {
      return resolution;
    }

    let nextState = resolution.item.state;
    const existingFound = this.foundCache.get(canonicalExplicitKey);
    if (
      existingFound?.resolution.status === "found"
      && existingFound.resolution.item.kind === "pr"
      && existingFound.resolution.item.state === "merged"
      && nextState !== "merged"
    ) {
      nextState = "merged";
    }

    const synced = this.syncedPrStates.get(canonicalExplicitKey);
    if (
      synced
      && (synced.seq > syncSeqBeforeRequest || synced.state === "merged")
      && shouldTransitionPullRequestState(nextState, synced.state)
    ) {
      nextState = synced.state;
    }

    if (nextState === resolution.item.state) {
      return resolution;
    }
    return {
      status: "found",
      item: {
        ...resolution.item,
        state: nextState,
      },
    };
  }

  /**
   * Synchronize cached pull request states from authoritative chat pull request snapshots
   * (sidebar `/api/chats` or repository-context updates) without triggering extra API calls.
   */
  syncPullRequests(pullRequests: readonly ChatPullRequest[]): void {
    if (pullRequests.length === 0 || getDemoStorage() !== undefined) {
      return;
    }

    const now = Date.now();
    const keysToNotify = new Set<string>();
    let changed = false;

    for (const pr of pullRequests) {
      const repository = parseGitHubPullRequestRepository(pr);
      if (!repository) {
        continue;
      }

      const repoLower = repository.toLowerCase();
      const explicitRefKey = formatGitHubReferenceKey(repository, pr.number, "issue_or_pr");
      const bareRefKey = formatGitHubReferenceKey(null, pr.number, "issue_or_pr");
      const nextState: GitHubReferenceState = pr.state;

      this.recordSyncedPullRequestState(explicitRefKey, pr.state);

      let updatedResolution: GitHubReferenceResolution | null = null;
      for (const [cacheKey, entry] of [...this.foundCache.entries()]) {
        if (
          entry.resolution.status === "found"
          && entry.resolution.item.kind === "pr"
          && entry.resolution.item.number === pr.number
          && (cacheKey === explicitRefKey || entry.resolution.item.repository.toLowerCase() === repoLower)
          && shouldTransitionPullRequestState(entry.resolution.item.state, nextState)
        ) {
          const candidate: GitHubReferenceResolution = {
            status: "found",
            item: {
              ...entry.resolution.item,
              state: nextState,
            },
          };
          const ttl = ttlForClientResolution(candidate);
          if (ttl !== null) {
            this.setBoundedMapEntry(this.foundCache, cacheKey, candidate, ttl, now);
            keysToNotify.add(globalListenerKey(cacheKey));
            changed = true;
            if (cacheKey === explicitRefKey || updatedResolution === null) {
              updatedResolution = candidate;
            }
          }
        }
      }

      for (const [scopedKey, entry] of [...this.scopedCache.entries()]) {
        const sepIndex = scopedKey.indexOf("\0");
        if (sepIndex <= 0) continue;
        const scopeKey = scopedKey.slice(0, sepIndex);
        const refKey = scopedKey.slice(sepIndex + 1);
        if (
          refKey === bareRefKey
          && entry.resolution.status === "found"
          && entry.resolution.item.kind === "pr"
          && entry.resolution.item.number === pr.number
          && entry.resolution.item.repository.toLowerCase() === repoLower
          && shouldTransitionPullRequestState(entry.resolution.item.state, nextState)
        ) {
          const nextEntryResolution: GitHubReferenceResolution = {
            status: "found",
            item: { ...entry.resolution.item, state: nextState },
          };
          const ttl = ttlForClientResolution(nextEntryResolution);
          if (ttl !== null) {
            this.setBoundedMapEntry(this.scopedCache, scopedKey, nextEntryResolution, ttl, now);
            keysToNotify.add(bareListenerKey(scopeKey, bareRefKey));
            changed = true;
          }
        }
      }

      if (updatedResolution) {
        const ttl = ttlForClientResolution(updatedResolution);
        if (ttl !== null) {
          for (const [chatScopeKey] of this.chatMeta.entries()) {
            const defaultRepo = this.getKnownDefaultRepository(chatScopeKey, now);
            if (defaultRepo?.toLowerCase() !== repoLower) continue;
            const bareKey = scopedEntryKey(chatScopeKey, bareRefKey);
            const bareEntry = this.scopedCache.get(bareKey);
            if (!bareEntry) {
              this.setBoundedMapEntry(this.scopedCache, bareKey, updatedResolution, ttl, now);
              keysToNotify.add(bareListenerKey(chatScopeKey, bareRefKey));
            } else if (bareEntry.resolution.status === "found" && bareEntry.resolution.item.kind === "pr") {
              if (shouldTransitionPullRequestState(bareEntry.resolution.item.state, nextState)) {
                this.setBoundedMapEntry(this.scopedCache, bareKey, updatedResolution, ttl, now);
                keysToNotify.add(bareListenerKey(chatScopeKey, bareRefKey));
              } else if (bareEntry.resolution.item.state !== nextState) {
                // Keep protected draft/merged bare entries newer than the updated explicit entry
                // so lookupCacheEntry does not fall back to the downgraded explicit resolution.
                bareEntry.seq = ++this.cacheSeq;
              }
            }
          }
        }
      }

      // Clear stale not_found entries if a PR now exists so active demands resolve from the warm server cache.
      let clearedNotFound = false;
      for (const [scopedKey, entry] of [...this.scopedCache.entries()]) {
        if (entry.resolution.status !== "not_found") continue;
        const sepIndex = scopedKey.indexOf("\0");
        if (sepIndex <= 0) continue;
        const scopeKey = scopedKey.slice(0, sepIndex);
        const refKey = scopedKey.slice(sepIndex + 1);
        if (refKey === explicitRefKey) {
          this.scopedCache.delete(scopedKey);
          keysToNotify.add(globalListenerKey(explicitRefKey));
          clearedNotFound = true;
        } else if (
          refKey === bareRefKey
          && this.chatMeta.get(scopeKey)?.defaultRepository?.toLowerCase() === repoLower
        ) {
          this.scopedCache.delete(scopedKey);
          keysToNotify.add(bareListenerKey(scopeKey, bareRefKey));
          clearedNotFound = true;
        }
      }

      if (clearedNotFound) {
        changed = true;
        for (const scopeDemands of this.activeDemands.values()) {
          for (const demand of scopeDemands.values()) {
            if (demand.kind !== "issue_or_pr" || demand.number !== pr.number) continue;
            const matchesExplicit = demand.repository?.toLowerCase() === repoLower;
            const matchesBare = demand.repository === null
              && this.chatMeta.get(demand.chatScopeKey)?.defaultRepository?.toLowerCase() === repoLower;
            if (matchesExplicit || matchesBare) {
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
      }
    }

    if (changed) {
      for (const key of keysToNotify) {
        this.notifyKey(key);
      }
      this.schedulePeriodicRefresh();
    }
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

    const flightKey = this.inFlightKeyFor(chatScopeKey, repository, number, kind);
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
      const repository = item.repository ?? null;
      if (!forceRefresh) {
        const cached = this.lookupCacheEntry(chatScopeKey, explicitScopeKey, repository, item.number, kind, nowBefore);
        if (cached && cached.expiresAt > nowBefore) {
          continue;
        }
      }
      const flightKey = this.inFlightKeyFor(chatScopeKey, repository, item.number, kind);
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

    const syncSeqBeforeRequest = this.prSyncSeq;
    const staleNotFoundToReenqueue: Array<{ repository: string | null; number: number }> = [];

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

        const isBare = refKey.startsWith("#");
        if (resolution.status === "found") {
          const itemKind: GitHubReferenceQueryKind = resolution.item.kind === "run" ? "run" : "issue_or_pr";
          const canonicalExplicitKey = formatGitHubReferenceKey(resolution.item.repository, resolution.item.number, itemKind);
          const effectiveResolution = this.reconcilePullRequestResolution(
            resolution,
            canonicalExplicitKey,
            syncSeqBeforeRequest,
          );
          const ttl = ttlForClientResolution(effectiveResolution);
          if (ttl === null) continue;

          this.setBoundedMapEntry(this.foundCache, canonicalExplicitKey, effectiveResolution, ttl, now);
          this.scopedCache.delete(scopedEntryKey(explicitScopeKey, canonicalExplicitKey));
          keysToNotify.add(globalListenerKey(canonicalExplicitKey));

          if (!isBare && refKey !== canonicalExplicitKey) {
            this.setBoundedMapEntry(this.foundCache, refKey, effectiveResolution, ttl, now);
            this.scopedCache.delete(scopedEntryKey(explicitScopeKey, refKey));
            keysToNotify.add(globalListenerKey(refKey));
          }

          if (isBare) {
            this.setBoundedMapEntry(this.scopedCache, scopedEntryKey(chatScopeKey, refKey), effectiveResolution, ttl, now);
            keysToNotify.add(bareListenerKey(chatScopeKey, refKey));
          }

          if (itemKind === "issue_or_pr") {
            const bareRefKey = formatGitHubReferenceKey(null, effectiveResolution.item.number, "issue_or_pr");
            const canonicalRepoLower = effectiveResolution.item.repository.toLowerCase();
            for (const [otherChatScopeKey, otherMeta] of this.chatMeta.entries()) {
              if (otherMeta.defaultRepository?.toLowerCase() === canonicalRepoLower) {
                this.setBoundedMapEntry(
                  this.scopedCache,
                  scopedEntryKey(otherChatScopeKey, bareRefKey),
                  effectiveResolution,
                  ttl,
                  now,
                );
                keysToNotify.add(bareListenerKey(otherChatScopeKey, bareRefKey));
              }
            }
          }
        } else {
          const ttl = ttlForClientResolution(resolution);
          if (ttl === null) continue;

          // If a PR appeared in a newer sidebar/repository snapshot while this request was in flight,
          // skip storing the stale not_found and re-fetch after clearing in-flight state.
          const parsedExplicit = !isBare ? parseExplicitRefKey(refKey) : null;
          const bareNumber = isBare && !refKey.startsWith("#run:") ? Number(refKey.slice(1)) : null;
          const notFoundExplicitKey = parsedExplicit && parsedExplicit.kind === "issue_or_pr"
            ? formatGitHubReferenceKey(parsedExplicit.repository, parsedExplicit.number, "issue_or_pr")
            : (bareNumber && Number.isSafeInteger(bareNumber) && bareNumber > 0 && response.defaultRepository
              ? formatGitHubReferenceKey(response.defaultRepository, bareNumber, "issue_or_pr")
              : null);
          const newerSync = notFoundExplicitKey ? this.syncedPrStates.get(notFoundExplicitKey) : undefined;
          if (newerSync && newerSync.seq > syncSeqBeforeRequest) {
            if (parsedExplicit) {
              staleNotFoundToReenqueue.push({ repository: parsedExplicit.repository, number: parsedExplicit.number });
            } else if (bareNumber) {
              staleNotFoundToReenqueue.push({ repository: null, number: bareNumber });
            }
            continue;
          }

          // not_found stays scoped to avoid poisoning other workspaces/hosts.
          const targetScope = isBare ? chatScopeKey : explicitScopeKey;
          this.setBoundedMapEntry(this.scopedCache, scopedEntryKey(targetScope, refKey), resolution, ttl, now);
          keysToNotify.add(isBare ? bareListenerKey(chatScopeKey, refKey) : globalListenerKey(refKey));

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

      if (hasUnavailableResult) {
        meta.unavailableUntil = Math.max(meta.unavailableUntil, now + UNAVAILABLE_COOLDOWN_MS);
        this.scheduleCooldownRetry(chatScopeKey, now);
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
    } finally {
      for (const key of trackedKeys) {
        this.inFlight.delete(key);
      }
      if (staleNotFoundToReenqueue.length > 0) {
        const retryNow = Date.now();
        const scopeDemands = this.activeDemands.get(chatScopeKey);
        for (const item of staleNotFoundToReenqueue) {
          const refKey = formatGitHubReferenceKey(item.repository, item.number, "issue_or_pr");
          if (scopeDemands?.has(refKey)) {
            this.enqueueReference(
              chatId,
              chatScopeKey,
              explicitScopeKey,
              item.repository,
              item.number,
              "issue_or_pr",
              retryNow,
            );
          }
        }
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
}

export const githubReferencesStore = new GitHubReferencesClientStore();
