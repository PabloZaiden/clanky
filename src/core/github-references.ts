/**
 * Batched, cached GitHub pull request and issue metadata resolution via `gh api graphql`.
 */

import { createLogger } from "@pablozaiden/webapp/server";
import {
  formatGitHubReferenceKey,
  isValidGitHubRepositorySlug,
  type GitHubReferenceMetadata,
  type GitHubReferenceQueryItem,
  type GitHubReferenceResolution,
  type GitHubReferenceState,
  type ResolveChatGitHubReferencesResponse,
} from "@/contracts/schemas/github-references";
import { isReadRecord as isRecord } from "@/shared/record";
import { normalizeGitHubRepositoryUrl } from "../lib/github-repository-url";
import type { CommandExecutor } from "./command-executor";

const log = createLogger("core:github-references");

const GH_GRAPHQL_TIMEOUT_MS = 10_000;
const OPEN_REFERENCE_TTL_MS = 5 * 60_000;
const SETTLED_REFERENCE_TTL_MS = 30 * 60_000;
const NOT_FOUND_REFERENCE_TTL_MS = 15 * 60_000;
const DEFAULT_REPOSITORY_TTL_MS = 5 * 60_000;
const HOST_UNAVAILABLE_COOLDOWN_MS = 90_000;
const MAX_CACHED_REFERENCES = 2_000;
const MAX_CACHED_REPOSITORIES = 500;
const MAX_CONCURRENT_PER_HOST = 2;

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

interface DeferredResolution {
  promise: Promise<GitHubReferenceResolution>;
  resolve: (value: GitHubReferenceResolution) => void;
}

function createDeferredResolution(): DeferredResolution {
  let resolve!: (value: GitHubReferenceResolution) => void;
  const promise = new Promise<GitHubReferenceResolution>((res) => {
    resolve = res;
  });
  return { promise, resolve };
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
  map.set(key, { value, expiresAt: Date.now() + ttlMs });
  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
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
    return resolution.item.state === "open" || resolution.item.state === "draft"
      ? OPEN_REFERENCE_TTL_MS
      : SETTLED_REFERENCE_TTL_MS;
  }
  return null;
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

function parseGraphQLReferenceNode(
  node: Record<string, unknown>,
  fallbackRepository: string,
  expectedNumber: number,
): GitHubReferenceMetadata | null {
  const typename = node["__typename"];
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

  if (typename === "PullRequest") {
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

  if (typename === "Issue") {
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

interface RepoQueryGroup {
  alias: string;
  repository: string;
  owner: string;
  name: string;
  items: Array<{ alias: string; number: number; cacheKey: string }>;
}

function buildGraphQLBatchQuery(groups: readonly RepoQueryGroup[]): string {
  const repoBlocks = groups.map((group) => {
    const itemFields = group.items.map((item) => (
      `${item.alias}: issueOrPullRequest(number: ${item.number}) {`
      + "__typename "
      + "... on PullRequest { number title url state isDraft } "
      + "... on Issue { number title url state stateReason }"
      + "}"
    )).join(" ");
    return `${group.alias}: repository(owner: "${group.owner}", name: "${group.name}") { nameWithOwner ${itemFields} }`;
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
}

class GitHubReferenceResolver {
  private readonly referenceCache = new Map<string, CacheEntry<GitHubReferenceResolution>>();
  private readonly defaultRepoCache = new Map<string, CacheEntry<string | null>>();
  private readonly hostUnavailableUntil = new Map<string, number>();
  private readonly inFlight = new Map<string, Promise<GitHubReferenceResolution>>();
  private readonly runningPerHost = new Map<string, number>();
  private readonly hostWaiters = new Map<string, Array<() => void>>();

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

  async resolveBatch(
    context: ResolveGitHubReferencesContext,
    references: readonly GitHubReferenceQueryItem[],
  ): Promise<ResolveChatGitHubReferencesResponse> {
    const defaultRepository = await this.resolveDefaultRepository(context);
    const hostScopeKey = JSON.stringify([context.ownerId, context.hostKey]);
    const now = Date.now();
    const results: Record<string, GitHubReferenceResolution> = {};
    const unavailableUntil = this.hostUnavailableUntil.get(hostScopeKey) ?? 0;
    const hostInCooldown = unavailableUntil > now;

    const pendingPromises: Array<{ responseKey: string; promise: Promise<GitHubReferenceResolution> }> = [];
    const toFetchByCacheKey = new Map<string, { repository: string; number: number; deferred: DeferredResolution }>();

    for (const ref of references) {
      const responseKey = formatGitHubReferenceKey(ref.repository, ref.number);
      if (Object.prototype.hasOwnProperty.call(results, responseKey)) {
        continue;
      }

      const targetRepo = ref.repository?.trim() || defaultRepository;
      if (!targetRepo) {
        results[responseKey] = { status: "not_found" };
        continue;
      }

      const repoLower = targetRepo.toLowerCase();
      const cacheKey = JSON.stringify([context.ownerId, context.hostKey, repoLower, ref.number]);
      const cached = getFreshCacheEntry(this.referenceCache, cacheKey, now);
      if (cached) {
        results[responseKey] = cached;
        continue;
      }

      const existingInFlight = this.inFlight.get(cacheKey);
      if (existingInFlight) {
        pendingPromises.push({ responseKey, promise: existingInFlight });
        continue;
      }

      if (hostInCooldown) {
        results[responseKey] = { status: "unavailable" };
        continue;
      }

      let pending = toFetchByCacheKey.get(cacheKey);
      if (!pending) {
        const deferred = createDeferredResolution();
        pending = { repository: targetRepo, number: ref.number, deferred };
        toFetchByCacheKey.set(cacheKey, pending);
        this.inFlight.set(cacheKey, deferred.promise);
      }
      pendingPromises.push({ responseKey, promise: pending.deferred.promise });
    }

    let batchAvailable = !hostInCooldown;

    if (toFetchByCacheKey.size > 0) {
      batchAvailable = await this.executeGraphQLBatch(context, hostScopeKey, toFetchByCacheKey);
    }

    if (pendingPromises.length > 0) {
      const settled = await Promise.all(
        pendingPromises.map(async ({ responseKey, promise }) => [responseKey, await promise] as const),
      );
      for (const [responseKey, resolution] of settled) {
        results[responseKey] = resolution;
      }
    }

    return {
      defaultRepository,
      available: batchAvailable,
      results,
    };
  }

  private async executeGraphQLBatch(
    context: ResolveGitHubReferencesContext,
    hostScopeKey: string,
    itemsByCacheKey: Map<string, { repository: string; number: number; deferred: DeferredResolution }>,
  ): Promise<boolean> {
    const groupsByRepo = new Map<string, RepoQueryGroup>();
    for (const [cacheKey, entry] of itemsByCacheKey) {
      const repoLower = entry.repository.toLowerCase();
      let group = groupsByRepo.get(repoLower);
      if (!group) {
        const slashIndex = entry.repository.indexOf("/");
        const owner = entry.repository.slice(0, slashIndex);
        const name = entry.repository.slice(slashIndex + 1);
        group = {
          alias: `r${groupsByRepo.size}`,
          repository: entry.repository,
          owner,
          name,
          items: [],
        };
        groupsByRepo.set(repoLower, group);
      }
      group.items.push({
        alias: `n${group.items.length}`,
        number: entry.number,
        cacheKey,
      });
    }

    const groups = [...groupsByRepo.values()];
    const query = buildGraphQLBatchQuery(groups);
    const resolvedByKey = new Map<string, GitHubReferenceResolution>();
    let available = true;

    try {
      const execResult = await this.runWithHostSlot(hostScopeKey, () => context.executor.exec(
        "gh",
        ["api", "graphql", "-f", `query=${query}`],
        {
          cwd: context.directory,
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
        available = false;
        this.hostUnavailableUntil.set(hostScopeKey, Date.now() + HOST_UNAVAILABLE_COOLDOWN_MS);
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
            for (const item of group.items) {
              resolvedByKey.set(item.cacheKey, resolution);
            }
            continue;
          }

          const canonicalRepo = typeof repoNode["nameWithOwner"] === "string"
            && isValidGitHubRepositorySlug(repoNode["nameWithOwner"])
            ? repoNode["nameWithOwner"]
            : group.repository;

          for (const item of group.items) {
            const itemNode = repoNode[item.alias];
            if (isRecord(itemNode)) {
              const metadata = parseGraphQLReferenceNode(itemNode, canonicalRepo, item.number);
              if (metadata) {
                anyResolvedOrNotFound = true;
                resolvedByKey.set(item.cacheKey, { status: "found", item: metadata });
              } else {
                resolvedByKey.set(item.cacheKey, { status: "unavailable" });
              }
            } else {
              const itemError = byPath.get(`${group.alias}.${item.alias}`);
              if (!itemError || itemError === "NOT_FOUND") {
                anyResolvedOrNotFound = true;
                resolvedByKey.set(item.cacheKey, { status: "not_found" });
              } else {
                resolvedByKey.set(item.cacheKey, { status: "unavailable" });
              }
            }
          }
        }

        if (anyResolvedOrNotFound) {
          this.hostUnavailableUntil.delete(hostScopeKey);
        } else if (hasFatalGlobalError || !execResult.success) {
          available = false;
          this.hostUnavailableUntil.set(hostScopeKey, Date.now() + HOST_UNAVAILABLE_COOLDOWN_MS);
        }
      }
    } catch (error) {
      available = false;
      this.hostUnavailableUntil.set(hostScopeKey, Date.now() + HOST_UNAVAILABLE_COOLDOWN_MS);
      log.debug("GitHub GraphQL reference lookup failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      for (const [cacheKey, entry] of itemsByCacheKey) {
        const resolution = resolvedByKey.get(cacheKey) ?? { status: "unavailable" };
        const ttl = ttlForResolution(resolution);
        if (ttl !== null) {
          setBoundedCacheEntry(this.referenceCache, cacheKey, resolution, ttl, MAX_CACHED_REFERENCES);
        }
        this.inFlight.delete(cacheKey);
        entry.deferred.resolve(resolution);
      }
    }

    return available;
  }
}

export const githubReferenceResolver = new GitHubReferenceResolver();
