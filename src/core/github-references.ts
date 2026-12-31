/**
 * Unified, batched, cached GitHub metadata resolution:
 * - Pull requests, issues, and active chat branch PRs coalesced per host via `gh api graphql`.
 * - GitHub Actions workflow runs resolved via `gh api --include` REST with ETag (`If-None-Match`).
 */

import { createLogger } from "@pablozaiden/webapp/server";
import type { ChatPullRequest } from "@/shared/chat";
import {
  formatGitHubReferenceKey,
  isValidGitHubRepositorySlug,
  type GitHubReferenceMetadata,
  type GitHubReferenceQueryItem,
  type GitHubReferenceQueryKind,
  type GitHubReferenceResolution,
  type GitHubReferenceState,
  type ResolveChatGitHubReferencesResponse,
} from "@/contracts/schemas/github-references";
import { isReadRecord as isRecord } from "@/shared/record";
import { normalizeGitHubRepositoryUrl } from "../lib/github-repository-url";
import { chatPullRequestCache } from "./chat-pull-request-cache";
import type { CommandExecutor } from "./command-executor";

const log = createLogger("core:github-references");

const GH_GRAPHQL_TIMEOUT_MS = 10_000;
const GH_REST_TIMEOUT_MS = 10_000;
const HOST_BATCH_COALESCE_MS = 50;
const MAX_GRAPHQL_BATCH_ITEMS = 40;
const OPEN_REFERENCE_TTL_MS = 5 * 60_000;
const SETTLED_REFERENCE_TTL_MS = 30 * 60_000;
const ACTIVE_RUN_TTL_MS = 45_000;
const COMPLETED_RUN_TTL_MS = 60 * 60_000;
const NOT_FOUND_REFERENCE_TTL_MS = 15 * 60_000;
const DEFAULT_REPOSITORY_TTL_MS = 5 * 60_000;
const HOST_UNAVAILABLE_COOLDOWN_MS = 90_000;
const MAX_CACHED_REFERENCES = 2_000;
const MAX_CACHED_NOT_FOUND = 1_000;
const MAX_CACHED_REPOSITORIES = 500;
const MAX_CONCURRENT_PER_HOST = 2;

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
  seq: number;
}

let nextCacheSeq = 0;

interface FoundCacheValue {
  resolution: Extract<GitHubReferenceResolution, { status: "found" }>;
  etag?: string;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setBoundedCacheEntry<T>(
  map: Map<string, CacheEntry<T>>,
  key: string,
  value: T,
  ttlMs: number,
  maxEntries: number,
): void {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, { value, expiresAt: Date.now() + ttlMs, seq: ++nextCacheSeq });
  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

function getCacheEntryWithFreshness<T>(
  map: Map<string, CacheEntry<T>>,
  key: string,
  now: number,
): { value: T; fresh: boolean; seq: number } | undefined {
  const entry = map.get(key);
  if (!entry) return undefined;
  map.delete(key);
  map.set(key, entry);
  return { value: entry.value, fresh: entry.expiresAt > now, seq: entry.seq };
}

function getFreshCacheEntry<T>(map: Map<string, CacheEntry<T>>, key: string, now: number): T | undefined {
  const entry = map.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    map.delete(key);
    return undefined;
  }
  map.delete(key);
  map.set(key, entry);
  return entry.value;
}

function ttlForResolution(resolution: GitHubReferenceResolution): number | null {
  if (resolution.status === "not_found") {
    return NOT_FOUND_REFERENCE_TTL_MS;
  }
  if (resolution.status === "found") {
    if (resolution.item.kind === "run") {
      return resolution.item.state === "queued" || resolution.item.state === "in_progress"
        ? ACTIVE_RUN_TTL_MS
        : COMPLETED_RUN_TTL_MS;
    }
    return resolution.item.state === "open" || resolution.item.state === "draft"
      ? OPEN_REFERENCE_TTL_MS
      : SETTLED_REFERENCE_TTL_MS;
  }
  return null;
}

function toChatPullRequestState(state: GitHubReferenceState): ChatPullRequest["state"] {
  if (state === "merged") return "merged";
  if (state === "closed") return "closed";
  return "open";
}

export function extractGitHubRepositorySlug(remoteUrl: string): string | null {
  const normalizedUrl = normalizeGitHubRepositoryUrl(remoteUrl);
  if (!normalizedUrl) return null;
  try {
    const segments = new URL(normalizedUrl).pathname.split("/").filter(Boolean);
    if (segments.length !== 2) return null;
    const slug = `${segments[0]}/${segments[1]}`;
    return isValidGitHubRepositorySlug(slug) ? slug : null;
  } catch {
    return null;
  }
}

function parseValidatedGitHubUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== "string") return null;
  try {
    const parsed = new URL(rawUrl);
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.hostname.toLowerCase() !== "github.com") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function parseGraphQLPullRequestNode(
  node: Record<string, unknown>,
  fallbackRepository: string,
  expectedNumber?: number,
): GitHubReferenceMetadata | null {
  const rawNumber = node["number"];
  const rawTitle = node["title"];
  const url = parseValidatedGitHubUrl(node["url"]);
  if (
    typeof rawNumber !== "number"
    || !Number.isSafeInteger(rawNumber)
    || rawNumber < 1
    || (expectedNumber !== undefined && rawNumber !== expectedNumber)
    || typeof rawTitle !== "string"
    || !url
  ) {
    return null;
  }

  const title = rawTitle.trim();
  if (!title) return null;

  const rawState = node["state"];
  const isDraft = node["isDraft"] === true;
  let state: GitHubReferenceState;
  if (rawState === "MERGED") {
    state = "merged";
  } else if (rawState === "CLOSED") {
    state = "closed";
  } else if (rawState === "OPEN") {
    state = isDraft ? "draft" : "open";
  } else {
    return null;
  }

  return {
    kind: "pr",
    repository: fallbackRepository,
    number: rawNumber,
    title,
    state,
    url,
  };
}

function parseGraphQLReferenceNode(
  node: Record<string, unknown>,
  fallbackRepository: string,
  expectedNumber: number,
): GitHubReferenceMetadata | null {
  const typename = node["__typename"];
  if (typename === "PullRequest") {
    return parseGraphQLPullRequestNode(node, fallbackRepository, expectedNumber);
  }

  if (typename === "Issue") {
    const rawNumber = node["number"];
    const rawTitle = node["title"];
    const url = parseValidatedGitHubUrl(node["url"]);
    if (
      typeof rawNumber !== "number"
      || !Number.isSafeInteger(rawNumber)
      || rawNumber !== expectedNumber
      || typeof rawTitle !== "string"
      || !url
    ) {
      return null;
    }

    const title = rawTitle.trim();
    if (!title) return null;

    const rawState = node["state"];
    const stateReason = node["stateReason"];
    let state: GitHubReferenceState;
    if (rawState === "OPEN") {
      state = "open";
    } else if (rawState === "CLOSED") {
      state = stateReason === "NOT_PLANNED"
        ? "not_planned"
        : stateReason === "COMPLETED"
          ? "completed"
          : "closed";
    } else {
      return null;
    }
    return {
      kind: "issue",
      repository: fallbackRepository,
      number: rawNumber,
      title,
      state,
      url,
    };
  }

  return null;
}

function mapWorkflowRunState(status: unknown, conclusion: unknown): GitHubReferenceState | null {
  if (typeof status !== "string" || !status) return null;
  const normalizedStatus = status.toLowerCase();
  if (normalizedStatus !== "completed") {
    return normalizedStatus === "in_progress" ? "in_progress" : "queued";
  }
  const normalizedConclusion = typeof conclusion === "string" ? conclusion.toLowerCase() : "";
  switch (normalizedConclusion) {
    case "success":
      return "success";
    case "failure":
    case "timed_out":
    case "startup_failure":
    case "action_required":
      return "failure";
    case "cancelled":
      return "cancelled";
    case "skipped":
    case "neutral":
    case "stale":
    case "":
      return "skipped";
    default:
      return "skipped";
  }
}

function parseWorkflowRunMetadata(
  node: Record<string, unknown>,
  fallbackRepository: string,
  expectedRunId: number,
): GitHubReferenceMetadata | null {
  const rawId = node["id"];
  const url = parseValidatedGitHubUrl(node["html_url"]);
  const state = mapWorkflowRunState(node["status"], node["conclusion"]);
  if (
    typeof rawId !== "number"
    || !Number.isSafeInteger(rawId)
    || rawId !== expectedRunId
    || !url
    || !state
  ) {
    return null;
  }

  const name = typeof node["name"] === "string" ? node["name"].trim() : "";
  const displayTitle = typeof node["display_title"] === "string" ? node["display_title"].trim() : "";
  const title = name && displayTitle && name !== displayTitle
    ? `${name}: ${displayTitle}`
    : (name || displayTitle || `Run #${expectedRunId}`);

  const repoNode = isRecord(node["repository"]) ? node["repository"] : null;
  const rawFullName = repoNode && typeof repoNode["full_name"] === "string" ? repoNode["full_name"].trim() : "";
  const repository = isValidGitHubRepositorySlug(rawFullName) ? rawFullName : fallbackRepository;

  return {
    kind: "run",
    repository,
    number: rawId,
    title,
    state,
    url,
  };
}

function parseGhApiIncludeOutput(stdout: string): {
  statusCode: number | null;
  etag: string | null;
  body: string;
} {
  if (!stdout.startsWith("HTTP/")) {
    const trimmed = stdout.trim();
    if (trimmed.startsWith("{")) {
      return { statusCode: 200, etag: null, body: trimmed };
    }
    return { statusCode: null, etag: null, body: trimmed };
  }

  let remaining = stdout;
  let lastHeaders = "";
  while (remaining.startsWith("HTTP/")) {
    const sepMatch = /\r?\n\r?\n/.exec(remaining);
    if (!sepMatch) {
      lastHeaders = remaining;
      remaining = "";
      break;
    }
    lastHeaders = remaining.slice(0, sepMatch.index);
    remaining = remaining.slice(sepMatch.index + sepMatch[0].length);
  }

  const statusMatch = /^HTTP\/\S+\s+(\d{3})\b/.exec(lastHeaders);
  const statusCode = statusMatch ? Number(statusMatch[1]) : null;
  const etagMatch = /^etag:\s*(.+)$/im.exec(lastHeaders);
  const etag = etagMatch?.[1]?.trim() || null;
  return { statusCode, etag, body: remaining.trim() };
}

interface RepoQueryGroup {
  alias: string;
  repository: string;
  owner: string;
  name: string;
  refItems: Array<{ alias: string; number: number; key: string }>;
  branchItems: Array<{ openAlias: string; anyAlias: string; branch: string; key: string }>;
}

function buildGraphQLBatchQuery(groups: readonly RepoQueryGroup[]): string {
  const repoBlocks = groups.map((group) => {
    const refFields = group.refItems.map((item) => (
      `${item.alias}: issueOrPullRequest(number: ${item.number}) {`
      + "__typename "
      + "... on PullRequest { number title url state isDraft } "
      + "... on Issue { number title url state stateReason }"
      + "}"
    ));
    const branchFields = group.branchItems.map((item) => {
      const encodedBranch = JSON.stringify(item.branch);
      return (
        `${item.openAlias}: pullRequests(headRefName: ${encodedBranch}, states: [OPEN], first: 1, orderBy: { field: CREATED_AT, direction: DESC }) {`
        + "nodes { number title url state isDraft }"
        + "} "
        + `${item.anyAlias}: pullRequests(headRefName: ${encodedBranch}, first: 1, orderBy: { field: CREATED_AT, direction: DESC }) {`
        + "nodes { number title url state isDraft }"
        + "}"
      );
    });
    const allFields = [...refFields, ...branchFields].join(" ");
    return `${group.alias}: repository(owner: ${JSON.stringify(group.owner)}, name: ${JSON.stringify(group.name)}) { nameWithOwner ${allFields} }`;
  });
  return `query { ${repoBlocks.join(" ")} }`;
}

function extractGraphQLErrorTypes(errors: unknown): {
  byPath: Map<string, string>;
  hasFatalGlobalError: boolean;
} {
  const byPath = new Map<string, string>();
  let hasFatalGlobalError = false;
  if (!Array.isArray(errors)) {
    return { byPath, hasFatalGlobalError };
  }
  for (const entry of errors) {
    if (!isRecord(entry)) continue;
    const type = typeof entry["type"] === "string" ? entry["type"] : "UNKNOWN";
    const path = Array.isArray(entry["path"])
      ? entry["path"].filter((segment): segment is string | number => typeof segment === "string" || typeof segment === "number")
      : [];
    if (path.length > 0) {
      byPath.set(path.map(String).join("."), type);
    } else if (type !== "NOT_FOUND") {
      hasFatalGlobalError = true;
    }
  }
  return { byPath, hasFatalGlobalError };
}

export interface ResolveGitHubReferencesContext {
  ownerId: string;
  hostKey: string;
  directory: string;
  executor: CommandExecutor;
  /** True when bare #123 references are ambiguous or unsupported (e.g. multi-git). */
  disableDefaultRepository?: boolean;
  /** Persisted workspace repository URL when already known without calling git. */
  persistedRepoUrl?: string | null;
  /** True for the execution owner's own requests; false for shared-workspace collaborators. */
  shareAcrossUserHosts?: boolean;
}

export interface ResolveGitHubReferencesOptions {
  forceRefresh?: boolean;
}

interface PendingGraphQLRefItem {
  repository: string;
  number: number;
  ownerId: string;
  hostKey: string;
  shareAcrossUserHosts: boolean;
  deferred: Deferred<GitHubReferenceResolution>;
}

interface PendingGraphQLBranchItem {
  repository: string;
  branch: string;
  ownerId: string;
  hostKey: string;
  shareAcrossUserHosts: boolean;
  deferred: Deferred<ChatPullRequest | null>;
}

interface PendingHostBatch {
  hostScopeKey: string;
  ownerId: string;
  hostKey: string;
  directory: string;
  executor: CommandExecutor;
  refItems: Map<string, PendingGraphQLRefItem>;
  branchItems: Map<string, PendingGraphQLBranchItem>;
  timer: ReturnType<typeof setTimeout> | null;
}

class GitHubReferenceResolver {
  private readonly foundCache = new Map<string, CacheEntry<FoundCacheValue>>();
  private readonly notFoundCache = new Map<string, CacheEntry<true>>();
  private readonly defaultRepoCache = new Map<string, CacheEntry<string | null>>();
  private readonly hostUnavailableUntil = new Map<string, number>();
  private readonly inFlightRefs = new Map<string, Promise<GitHubReferenceResolution>>();
  private readonly inFlightBranches = new Map<string, Promise<ChatPullRequest | null>>();
  private readonly pendingHostBatches = new Map<string, PendingHostBatch>();
  private readonly runningPerHost = new Map<string, number>();
  private readonly hostWaiters = new Map<string, Array<() => void>>();

  private foundCacheKey(
    ownerId: string,
    hostKey: string,
    kind: GitHubReferenceQueryKind,
    repoLower: string,
    number: number,
    shareAcrossUserHosts: boolean,
  ): string {
    return shareAcrossUserHosts
      ? JSON.stringify(["user", ownerId, kind, repoLower, number])
      : JSON.stringify(["host", ownerId, hostKey, kind, repoLower, number]);
  }

  private notFoundCacheKey(
    ownerId: string,
    hostKey: string,
    kind: GitHubReferenceQueryKind,
    repoLower: string,
    number: number,
  ): string {
    return JSON.stringify([ownerId, hostKey, kind, repoLower, number]);
  }

  private storeFoundResolution(
    ownerId: string,
    hostKey: string,
    kind: GitHubReferenceQueryKind,
    repository: string,
    number: number,
    item: GitHubReferenceMetadata,
    shareAcrossUserHosts: boolean,
    etag?: string,
  ): Extract<GitHubReferenceResolution, { status: "found" }> {
    const resolution: Extract<GitHubReferenceResolution, { status: "found" }> = { status: "found", item };
    const ttl = ttlForResolution(resolution);
    const repoLower = repository.toLowerCase();
    const canonicalRepoLower = item.repository.toLowerCase();

    if (ttl !== null) {
      const value: FoundCacheValue = etag ? { resolution, etag } : { resolution };
      const primaryKey = this.foundCacheKey(ownerId, hostKey, kind, repoLower, number, shareAcrossUserHosts);
      setBoundedCacheEntry(this.foundCache, primaryKey, value, ttl, MAX_CACHED_REFERENCES);
      if (canonicalRepoLower !== repoLower) {
        const canonicalKey = this.foundCacheKey(ownerId, hostKey, kind, canonicalRepoLower, number, shareAcrossUserHosts);
        setBoundedCacheEntry(this.foundCache, canonicalKey, value, ttl, MAX_CACHED_REFERENCES);
      }
      // Also populate the host-scoped entry so collaborators on the same host share fresh data.
      if (shareAcrossUserHosts) {
        const hostScopedKey = this.foundCacheKey(ownerId, hostKey, kind, repoLower, number, false);
        setBoundedCacheEntry(this.foundCache, hostScopedKey, value, ttl, MAX_CACHED_REFERENCES);
      }
    }

    this.notFoundCache.delete(this.notFoundCacheKey(ownerId, hostKey, kind, repoLower, number));
    if (canonicalRepoLower !== repoLower) {
      this.notFoundCache.delete(this.notFoundCacheKey(ownerId, hostKey, kind, canonicalRepoLower, number));
    }

    if (item.kind === "pr") {
      chatPullRequestCache.syncPullRequestState(
        ownerId,
        item.repository,
        item.number,
        toChatPullRequestState(item.state),
      );
    }

    return resolution;
  }

  private storeNotFoundResolution(
    ownerId: string,
    hostKey: string,
    kind: GitHubReferenceQueryKind,
    repoLower: string,
    number: number,
  ): void {
    const notFoundKey = this.notFoundCacheKey(ownerId, hostKey, kind, repoLower, number);
    setBoundedCacheEntry(this.notFoundCache, notFoundKey, true, NOT_FOUND_REFERENCE_TTL_MS, MAX_CACHED_NOT_FOUND);
    const hostFoundKey = this.foundCacheKey(ownerId, hostKey, kind, repoLower, number, false);
    this.foundCache.delete(hostFoundKey);
  }

  private lookupFoundCache(
    ownerId: string,
    hostKey: string,
    kind: GitHubReferenceQueryKind,
    repoLower: string,
    number: number,
    shareAcrossUserHosts: boolean,
    now: number,
  ): { value: FoundCacheValue; fresh: boolean; seq: number } | undefined {
    const primaryKey = this.foundCacheKey(ownerId, hostKey, kind, repoLower, number, shareAcrossUserHosts);
    const direct = getCacheEntryWithFreshness(this.foundCache, primaryKey, now);
    if (direct) return direct;
    if (shareAcrossUserHosts) {
      const hostScopedKey = this.foundCacheKey(ownerId, hostKey, kind, repoLower, number, false);
      return getCacheEntryWithFreshness(this.foundCache, hostScopedKey, now);
    }
    return undefined;
  }

  private async runWithHostSlot<T>(hostScopeKey: string, task: () => Promise<T>): Promise<T> {
    const running = this.runningPerHost.get(hostScopeKey) ?? 0;
    if (running >= MAX_CONCURRENT_PER_HOST) {
      await new Promise<void>((resolve) => {
        const queue = this.hostWaiters.get(hostScopeKey) ?? [];
        queue.push(resolve);
        this.hostWaiters.set(hostScopeKey, queue);
      });
    } else {
      this.runningPerHost.set(hostScopeKey, running + 1);
    }
    try {
      return await task();
    } finally {
      const waiters = this.hostWaiters.get(hostScopeKey);
      const nextWaiter = waiters?.shift();
      if (waiters && waiters.length === 0) {
        this.hostWaiters.delete(hostScopeKey);
      }
      if (nextWaiter) {
        // Transfer this occupied slot directly so concurrent arrivals cannot exceed the cap.
        nextWaiter();
      } else {
        const nextCount = (this.runningPerHost.get(hostScopeKey) ?? 1) - 1;
        if (nextCount <= 0) {
          this.runningPerHost.delete(hostScopeKey);
        } else {
          this.runningPerHost.set(hostScopeKey, nextCount);
        }
      }
    }
  }

  private async resolveDefaultRepository(context: ResolveGitHubReferencesContext): Promise<string | null> {
    if (context.disableDefaultRepository) {
      return null;
    }

    const persisted = context.persistedRepoUrl?.trim();
    if (persisted) {
      return extractGitHubRepositorySlug(persisted);
    }

    const cacheKey = JSON.stringify([context.ownerId, context.hostKey, context.directory]);
    const now = Date.now();
    const cached = getFreshCacheEntry(this.defaultRepoCache, cacheKey, now);
    if (cached !== undefined) {
      return cached;
    }

    let slug: string | null = null;
    try {
      const origin = await context.executor.execGit(
        context.directory,
        ["remote", "get-url", "origin"],
        { scope: "repository", logFailures: false },
      );
      if (origin.success && origin.stdout.trim()) {
        slug = extractGitHubRepositorySlug(origin.stdout.trim());
      } else {
        const remotes = await context.executor.execGit(
          context.directory,
          ["remote", "-v"],
          { scope: "repository", logFailures: false },
        );
        if (remotes.success) {
          const fetches = new Set(
            remotes.stdout.split(/\r?\n/).flatMap((line) => {
              const match = /^\S+\s+(\S+) \(fetch\)$/.exec(line);
              return match?.[1] ? [match[1]] : [];
            }),
          );
          if (fetches.size === 1) {
            slug = extractGitHubRepositorySlug([...fetches][0]!);
          }
        }
      }
    } catch {
      slug = null;
    }

    setBoundedCacheEntry(this.defaultRepoCache, cacheKey, slug, DEFAULT_REPOSITORY_TTL_MS, MAX_CACHED_REPOSITORIES);
    return slug;
  }

  private getOrCreatePendingHostBatch(context: ResolveGitHubReferencesContext, hostScopeKey: string): PendingHostBatch {
    let batch = this.pendingHostBatches.get(hostScopeKey);
    if (!batch) {
      batch = {
        hostScopeKey,
        ownerId: context.ownerId,
        hostKey: context.hostKey,
        directory: context.directory,
        executor: context.executor,
        refItems: new Map(),
        branchItems: new Map(),
        timer: null,
      };
      this.pendingHostBatches.set(hostScopeKey, batch);
    }
    return batch;
  }

  private scheduleOrFlushHostBatch(batch: PendingHostBatch): void {
    const totalSize = batch.refItems.size + batch.branchItems.size;
    if (totalSize >= MAX_GRAPHQL_BATCH_ITEMS) {
      this.flushHostBatch(batch.hostScopeKey);
      return;
    }
    if (batch.timer === null) {
      batch.timer = setTimeout(() => {
        this.flushHostBatch(batch.hostScopeKey);
      }, HOST_BATCH_COALESCE_MS);
      if (typeof batch.timer === "object" && "unref" in batch.timer && typeof batch.timer.unref === "function") {
        batch.timer.unref();
      }
    }
  }

  private flushHostBatch(hostScopeKey: string): void {
    const batch = this.pendingHostBatches.get(hostScopeKey);
    if (!batch) return;
    if (batch.timer !== null) {
      clearTimeout(batch.timer);
      batch.timer = null;
    }
    this.pendingHostBatches.delete(hostScopeKey);
    if (batch.refItems.size === 0 && batch.branchItems.size === 0) return;
    void this.executeUnifiedGraphQLBatch(batch);
  }

  async resolveBranchPullRequest(
    context: ResolveGitHubReferencesContext,
    repository: string,
    branch: string,
    options?: ResolveGitHubReferencesOptions,
  ): Promise<ChatPullRequest | null> {
    if (!isValidGitHubRepositorySlug(repository) || !branch || branch.length > 255 || /[\x00-\x1f\x7f]/.test(branch)) {
      throw new Error("Invalid repository or branch for GraphQL pull request lookup");
    }

    const hostScopeKey = JSON.stringify([context.ownerId, context.hostKey]);
    const now = Date.now();
    const forceRefresh = options?.forceRefresh === true;
    const unavailableUntil = this.hostUnavailableUntil.get(hostScopeKey) ?? 0;
    if (!forceRefresh && unavailableUntil > now) {
      throw new Error("GitHub host lookup is in cooldown");
    }

    const shareAcrossUserHosts = context.shareAcrossUserHosts !== false;
    const inFlightKey = JSON.stringify([context.ownerId, context.hostKey, repository.toLowerCase(), branch]);
    const existing = this.inFlightBranches.get(inFlightKey);
    if (existing) {
      return existing;
    }

    const deferred = createDeferred<ChatPullRequest | null>();
    this.inFlightBranches.set(inFlightKey, deferred.promise);

    const batch = this.getOrCreatePendingHostBatch(context, hostScopeKey);
    batch.branchItems.set(inFlightKey, {
      repository,
      branch,
      ownerId: context.ownerId,
      hostKey: context.hostKey,
      shareAcrossUserHosts,
      deferred,
    });
    this.scheduleOrFlushHostBatch(batch);

    return deferred.promise;
  }

  async resolveBatch(
    context: ResolveGitHubReferencesContext,
    references: readonly GitHubReferenceQueryItem[],
    options?: ResolveGitHubReferencesOptions,
  ): Promise<ResolveChatGitHubReferencesResponse> {
    const needsDefaultRepo = references.some((ref) => (ref.kind ?? "issue_or_pr") !== "run" && !ref.repository?.trim());
    const defaultRepository = needsDefaultRepo || !context.disableDefaultRepository
      ? await this.resolveDefaultRepository(context)
      : null;

    const hostScopeKey = JSON.stringify([context.ownerId, context.hostKey]);
    const shareAcrossUserHosts = context.shareAcrossUserHosts !== false;
    const forceRefresh = options?.forceRefresh === true;
    const now = Date.now();
    const results: Record<string, GitHubReferenceResolution> = {};
    const unavailableUntil = this.hostUnavailableUntil.get(hostScopeKey) ?? 0;
    const hostInCooldown = !forceRefresh && unavailableUntil > now;

    const pendingPromises: Array<{ responseKey: string; promise: Promise<GitHubReferenceResolution> }> = [];
    const runFetchTasks: Array<() => Promise<void>> = [];

    for (const ref of references) {
      const kind: GitHubReferenceQueryKind = ref.kind ?? "issue_or_pr";
      const responseKey = formatGitHubReferenceKey(ref.repository, ref.number, kind);
      if (Object.prototype.hasOwnProperty.call(results, responseKey)) {
        continue;
      }

      const targetRepo = ref.repository?.trim() || (kind === "run" ? null : defaultRepository);
      if (!targetRepo) {
        results[responseKey] = { status: "not_found" };
        continue;
      }

      const repoLower = targetRepo.toLowerCase();
      const foundEntry = this.lookupFoundCache(
        context.ownerId,
        context.hostKey,
        kind,
        repoLower,
        ref.number,
        shareAcrossUserHosts,
        now,
      );
      const notFoundKey = this.notFoundCacheKey(context.ownerId, context.hostKey, kind, repoLower, ref.number);
      const notFoundEntry = getCacheEntryWithFreshness(this.notFoundCache, notFoundKey, now);
      const notFoundSupersedes = Boolean(notFoundEntry && (!foundEntry || notFoundEntry.seq >= foundEntry.seq));

      if (!forceRefresh) {
        if (notFoundSupersedes) {
          if (notFoundEntry?.fresh) {
            results[responseKey] = { status: "not_found" };
            continue;
          }
        } else if (foundEntry?.fresh) {
          results[responseKey] = foundEntry.value.resolution;
          continue;
        }
      }

      // Keep in-flight lookups host-scoped so an unauthenticated or failing host
      // cannot suppress a concurrent lookup on another host with repository access.
      const inFlightKey = JSON.stringify(["host", context.ownerId, context.hostKey, kind, repoLower, ref.number]);
      const existingInFlight = this.inFlightRefs.get(inFlightKey);
      if (existingInFlight) {
        pendingPromises.push({ responseKey, promise: existingInFlight });
        continue;
      }

      if (hostInCooldown) {
        results[responseKey] = { status: "unavailable" };
        continue;
      }

      const deferred = createDeferred<GitHubReferenceResolution>();
      this.inFlightRefs.set(inFlightKey, deferred.promise);
      pendingPromises.push({ responseKey, promise: deferred.promise });

      if (kind === "run") {
        const previousFound = notFoundSupersedes ? undefined : foundEntry?.value;
        runFetchTasks.push(async () => {
          const resolution = await this.executeWorkflowRunLookup(
            context,
            hostScopeKey,
            targetRepo,
            ref.number,
            shareAcrossUserHosts,
            previousFound,
          );
          this.inFlightRefs.delete(inFlightKey);
          deferred.resolve(resolution);
        });
      } else {
        const batch = this.getOrCreatePendingHostBatch(context, hostScopeKey);
        batch.refItems.set(inFlightKey, {
          repository: targetRepo,
          number: ref.number,
          ownerId: context.ownerId,
          hostKey: context.hostKey,
          shareAcrossUserHosts,
          deferred,
        });
        this.scheduleOrFlushHostBatch(batch);
      }
    }

    if (runFetchTasks.length > 0) {
      await Promise.all(runFetchTasks.map((task) => task()));
    }

    if (pendingPromises.length > 0) {
      const settled = await Promise.all(
        pendingPromises.map(async ({ responseKey, promise }) => [responseKey, await promise] as const),
      );
      for (const [responseKey, resolution] of settled) {
        results[responseKey] = resolution;
      }
    }

    const postUnavailableUntil = this.hostUnavailableUntil.get(hostScopeKey) ?? 0;
    const anyUnavailable = Object.values(results).some((entry) => entry.status === "unavailable");
    const available = postUnavailableUntil <= Date.now() && !(hostInCooldown && anyUnavailable);

    return {
      defaultRepository,
      available,
      results,
    };
  }

  private async executeWorkflowRunLookup(
    context: ResolveGitHubReferencesContext,
    hostScopeKey: string,
    repository: string,
    runId: number,
    shareAcrossUserHosts: boolean,
    previousFound?: FoundCacheValue,
  ): Promise<GitHubReferenceResolution> {
    const slashIndex = repository.indexOf("/");
    const owner = repository.slice(0, slashIndex);
    const name = repository.slice(slashIndex + 1);
    const args = ["api", "--include", `repos/${owner}/${name}/actions/runs/${runId}`];
    if (previousFound?.etag) {
      args.push("-H", `If-None-Match: ${previousFound.etag}`);
    }

    try {
      const execResult = await this.runWithHostSlot(hostScopeKey, () => context.executor.exec(
        "gh",
        args,
        {
          cwd: context.directory,
          timeout: GH_REST_TIMEOUT_MS,
          logFailures: false,
        },
      ));

      const { statusCode, etag, body } = parseGhApiIncludeOutput(execResult.stdout);

      if (statusCode === 304 && previousFound) {
        this.hostUnavailableUntil.delete(hostScopeKey);
        return this.storeFoundResolution(
          context.ownerId,
          context.hostKey,
          "run",
          repository,
          runId,
          previousFound.resolution.item,
          shareAcrossUserHosts,
          etag ?? previousFound.etag,
        );
      }

      if (statusCode === 200 && body.startsWith("{")) {
        let parsed: unknown = null;
        try {
          parsed = JSON.parse(body);
        } catch {
          parsed = null;
        }
        if (isRecord(parsed)) {
          const metadata = parseWorkflowRunMetadata(parsed, repository, runId);
          if (metadata) {
            this.hostUnavailableUntil.delete(hostScopeKey);
            return this.storeFoundResolution(
              context.ownerId,
              context.hostKey,
              "run",
              repository,
              runId,
              metadata,
              shareAcrossUserHosts,
              etag ?? undefined,
            );
          }
        }
      }

      if (statusCode === 404) {
        this.hostUnavailableUntil.delete(hostScopeKey);
        this.storeNotFoundResolution(context.ownerId, context.hostKey, "run", repository.toLowerCase(), runId);
        return { status: "not_found" };
      }

      this.hostUnavailableUntil.set(hostScopeKey, Date.now() + HOST_UNAVAILABLE_COOLDOWN_MS);
      log.debug("GitHub REST workflow run lookup unavailable", {
        exitCode: execResult.exitCode,
        statusCode,
      });
      return { status: "unavailable" };
    } catch (error) {
      this.hostUnavailableUntil.set(hostScopeKey, Date.now() + HOST_UNAVAILABLE_COOLDOWN_MS);
      log.debug("GitHub REST workflow run lookup failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return { status: "unavailable" };
    }
  }

  private async executeUnifiedGraphQLBatch(batch: PendingHostBatch): Promise<void> {
    const groupsByRepo = new Map<string, RepoQueryGroup>();
    const ensureGroup = (repository: string): RepoQueryGroup => {
      const repoLower = repository.toLowerCase();
      let group = groupsByRepo.get(repoLower);
      if (!group) {
        const slashIndex = repository.indexOf("/");
        const owner = repository.slice(0, slashIndex);
        const name = repository.slice(slashIndex + 1);
        group = {
          alias: `r${groupsByRepo.size}`,
          repository,
          owner,
          name,
          refItems: [],
          branchItems: [],
        };
        groupsByRepo.set(repoLower, group);
      }
      return group;
    };

    for (const [key, entry] of batch.refItems) {
      const group = ensureGroup(entry.repository);
      group.refItems.push({
        alias: `n${group.refItems.length}`,
        number: entry.number,
        key,
      });
    }

    for (const [key, entry] of batch.branchItems) {
      const group = ensureGroup(entry.repository);
      const idx = group.branchItems.length;
      group.branchItems.push({
        openAlias: `b${idx}o`,
        anyAlias: `b${idx}a`,
        branch: entry.branch,
        key,
      });
    }

    const groups = [...groupsByRepo.values()];
    const query = buildGraphQLBatchQuery(groups);
    const resolvedRefs = new Map<string, GitHubReferenceResolution>();
    const resolvedBranches = new Map<string, { ok: true; value: ChatPullRequest | null } | { ok: false; error: Error }>();

    try {
      const execResult = await this.runWithHostSlot(batch.hostScopeKey, () => batch.executor.exec(
        "gh",
        ["api", "graphql", "-f", `query=${query}`],
        {
          cwd: batch.directory,
          timeout: GH_GRAPHQL_TIMEOUT_MS,
          logFailures: false,
        },
      ));

      const rawStdout = execResult.stdout.trim();
      let parsed: unknown = null;
      if (rawStdout.startsWith("{")) {
        try {
          parsed = JSON.parse(rawStdout);
        } catch {
          parsed = null;
        }
      }

      if (!isRecord(parsed) || !isRecord(parsed["data"])) {
        this.hostUnavailableUntil.set(batch.hostScopeKey, Date.now() + HOST_UNAVAILABLE_COOLDOWN_MS);
        log.debug("GitHub GraphQL reference lookup unavailable", {
          exitCode: execResult.exitCode,
        });
      } else {
        const data = parsed["data"];
        const { byPath, hasFatalGlobalError } = extractGraphQLErrorTypes(parsed["errors"]);
        let anyResolvedOrNotFound = false;

        for (const group of groups) {
          const repoNode = data[group.alias];
          if (!isRecord(repoNode)) {
            const repoError = byPath.get(group.alias);
            const resolution: GitHubReferenceResolution = repoError === "NOT_FOUND"
              ? { status: "not_found" }
              : { status: "unavailable" };
            if (resolution.status === "not_found") {
              anyResolvedOrNotFound = true;
            }
            for (const item of group.refItems) {
              resolvedRefs.set(item.key, resolution);
            }
            for (const item of group.branchItems) {
              resolvedBranches.set(item.key, {
                ok: false,
                error: new Error(repoError === "NOT_FOUND"
                  ? "GitHub repository not found for pull request lookup"
                  : "GitHub pull request lookup unavailable"),
              });
            }
            continue;
          }

          const canonicalRepo = typeof repoNode["nameWithOwner"] === "string"
            && isValidGitHubRepositorySlug(repoNode["nameWithOwner"])
            ? repoNode["nameWithOwner"]
            : group.repository;

          for (const item of group.refItems) {
            const entry = batch.refItems.get(item.key)!;
            const itemNode = repoNode[item.alias];
            if (isRecord(itemNode)) {
              const metadata = parseGraphQLReferenceNode(itemNode, canonicalRepo, item.number);
              if (metadata) {
                anyResolvedOrNotFound = true;
                resolvedRefs.set(
                  item.key,
                  this.storeFoundResolution(
                    entry.ownerId,
                    entry.hostKey,
                    "issue_or_pr",
                    entry.repository,
                    item.number,
                    metadata,
                    entry.shareAcrossUserHosts,
                  ),
                );
              } else {
                resolvedRefs.set(item.key, { status: "unavailable" });
              }
            } else {
              const itemError = byPath.get(`${group.alias}.${item.alias}`);
              if (!itemError || itemError === "NOT_FOUND") {
                anyResolvedOrNotFound = true;
                resolvedRefs.set(item.key, { status: "not_found" });
              } else {
                resolvedRefs.set(item.key, { status: "unavailable" });
              }
            }
          }

          for (const item of group.branchItems) {
            const entry = batch.branchItems.get(item.key)!;
            const openConn = repoNode[item.openAlias];
            const anyConn = repoNode[item.anyAlias];
            const openError = byPath.get(`${group.alias}.${item.openAlias}`);
            const anyError = byPath.get(`${group.alias}.${item.anyAlias}`);

            if (!isRecord(openConn) || !isRecord(anyConn) || openError || anyError) {
              resolvedBranches.set(item.key, {
                ok: false,
                error: new Error("GitHub branch pull request lookup unavailable"),
              });
              continue;
            }

            const openNodes = Array.isArray(openConn["nodes"]) ? openConn["nodes"] : [];
            const anyNodes = Array.isArray(anyConn["nodes"]) ? anyConn["nodes"] : [];
            const chosenRaw = isRecord(openNodes[0]) ? openNodes[0] : (isRecord(anyNodes[0]) ? anyNodes[0] : null);

            if (!chosenRaw) {
              anyResolvedOrNotFound = true;
              resolvedBranches.set(item.key, { ok: true, value: null });
              continue;
            }

            const metadata = parseGraphQLPullRequestNode(chosenRaw, canonicalRepo);
            if (!metadata) {
              resolvedBranches.set(item.key, {
                ok: false,
                error: new Error("Invalid pull request node in GraphQL response"),
              });
              continue;
            }

            anyResolvedOrNotFound = true;
            this.storeFoundResolution(
              entry.ownerId,
              entry.hostKey,
              "issue_or_pr",
              entry.repository,
              metadata.number,
              metadata,
              entry.shareAcrossUserHosts,
            );
            resolvedBranches.set(item.key, {
              ok: true,
              value: {
                number: metadata.number,
                url: metadata.url,
                state: toChatPullRequestState(metadata.state),
              },
            });
          }
        }

        if (anyResolvedOrNotFound) {
          this.hostUnavailableUntil.delete(batch.hostScopeKey);
        } else if (hasFatalGlobalError || !execResult.success) {
          this.hostUnavailableUntil.set(batch.hostScopeKey, Date.now() + HOST_UNAVAILABLE_COOLDOWN_MS);
        }
      }
    } catch (error) {
      this.hostUnavailableUntil.set(batch.hostScopeKey, Date.now() + HOST_UNAVAILABLE_COOLDOWN_MS);
      log.debug("GitHub GraphQL reference lookup failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      for (const [key, entry] of batch.refItems) {
        const resolution = resolvedRefs.get(key) ?? { status: "unavailable" };
        if (resolution.status === "not_found") {
          this.storeNotFoundResolution(
            entry.ownerId,
            entry.hostKey,
            "issue_or_pr",
            entry.repository.toLowerCase(),
            entry.number,
          );
        }
        this.inFlightRefs.delete(key);
        entry.deferred.resolve(resolution);
      }

      for (const [key, entry] of batch.branchItems) {
        const outcome = resolvedBranches.get(key);
        this.inFlightBranches.delete(key);
        if (outcome?.ok) {
          entry.deferred.resolve(outcome.value);
        } else {
          entry.deferred.reject(outcome?.error ?? new Error("GitHub branch pull request lookup unavailable"));
        }
      }
    }
  }
}

export const githubReferenceResolver = new GitHubReferenceResolver();
