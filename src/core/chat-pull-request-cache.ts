import { createLogger } from "@pablozaiden/webapp/server";
import type { ChatPullRequest, ChatRepositoryContext } from "@/shared/chat";
import { DomainError } from "../domain/domain-error";
import { SimpleEventEmitter } from "./event-emitter";

const log = createLogger("core:chat-pull-requests");
const MAX_PROBES = 1_000;
const MAX_QUEUED = 200;
const MAX_RUNNING = 16;
const MAX_PER_HOST = 8;
const PERIODIC_REFRESH_MS = 3 * 60_000;
const MAX_RETRY_MS = 15 * 60_000;
const COALESCE_MS = 10_000;

export interface ChatPullRequestChange {
  type: "chat.pull-requests";
  chatId: string;
  merged?: boolean;
}

export const chatPullRequestEvents = new SimpleEventEmitter<ChatPullRequestChange>();

export interface ChatPullRequestTarget {
  ownerId: string;
  chatId: string;
  hostKey: string;
  association: string;
  repositories: readonly (string | null)[];
}

export interface ChatPullRequestRead {
  context: ChatRepositoryContext;
  probeKey?: string;
  probeVersion?: number;
}

export interface ChatPullRequestRefreshOptions {
  active?: boolean;
  immediate?: boolean;
  requestedAt?: number;
  ifUnresolvedSince?: number;
  signal?: AbortSignal;
}

type Load = (repository: string | null, freshAfter: number) => Promise<ChatPullRequestRead | null>;

interface Observation {
  repository: string | null;
  branch?: string | null;
  probeKey?: string;
  probeVersion?: number;
  result?: ChatRepositoryContext;
  checkedAt: number;
  failures: number;
  retryAt: number;
  running?: Promise<void>;
  runningFreshAfter?: number;
  lastSuccessFreshAfter?: number;
  retryOnFailureSince?: number;
  refreshAt?: number;
}

interface TargetEntry {
  ownerId: string;
  chatId: string;
  association: string;
  observations: Map<string | null, Observation>;
}

interface Probe {
  startedAt: number;
  result?: ProbeResult;
  running?: Promise<ProbeResult>;
}

interface ProbeResult {
  pullRequest: ChatPullRequest | null;
  version: number;
}

interface Job {
  hostKey: string;
  run(): Promise<void>;
  cancel(): void;
}

export function pullRequestTargetKey(ownerId: string, chatId: string): string {
  return JSON.stringify([ownerId, chatId]);
}

export class ChatPullRequestCache {
  private readonly targets = new Map<string, TargetEntry>();
  private readonly probes = new Map<string, Probe>();
  private readonly queue: Job[] = [];
  private readonly active = new Set<Promise<void>>();
  private readonly runningByHost = new Map<string, number>();
  private probeVersion = 0;
  private backgroundEnabled = false;
  private stopped = false;

  setBackgroundRefresh(enabled: boolean): void {
    this.backgroundEnabled = enabled;
  }

  hasPullRequests(ownerId: string, chatId: string): boolean {
    return this.entryHasPullRequests(this.targets.get(pullRequestTargetKey(ownerId, chatId)));
  }

  hasMismatchedAssociation(target: ChatPullRequestTarget): boolean {
    const previous = this.targets.get(pullRequestTargetKey(target.ownerId, target.chatId));
    return previous !== undefined && previous.association !== target.association;
  }

  get(target: ChatPullRequestTarget): ChatPullRequest[] {
    const entry = this.targets.get(pullRequestTargetKey(target.ownerId, target.chatId));
    if (entry?.association !== target.association) return [];
    return target.repositories.flatMap((repository) => {
      const pr = entry.observations.get(repository)?.result?.pullRequest;
      return pr ? [pr] : [];
    });
  }

  async refresh(
    target: ChatPullRequestTarget,
    load: Load,
    options: ChatPullRequestRefreshOptions,
  ): Promise<void> {
    if (!this.backgroundEnabled || this.stopped || options.signal?.aborted) return;
    const key = pullRequestTargetKey(target.ownerId, target.chatId);
    const entry = this.entry(key, target);
    const now = Date.now();
    const isConditional = options.ifUnresolvedSince !== undefined;
    const immediateSince = options.immediate && !isConditional ? (options.requestedAt ?? now) : undefined;
    if (immediateSince !== undefined) {
      for (const repository of target.repositories) {
        const observation = this.observation(entry, repository);
        const alreadyCovered = (observation.lastSuccessFreshAfter ?? 0) >= immediateSince
          || (observation.refreshAt ?? 0) >= immediateSince
          || (observation.running !== undefined && (observation.runningFreshAfter ?? 0) >= immediateSince);
        if (!alreadyCovered) {
          observation.refreshAt = Math.max(observation.refreshAt ?? 0, immediateSince);
          observation.retryOnFailureSince = undefined;
        }
      }
    }
    for (const repository of target.repositories) {
      if (!this.backgroundEnabled || this.stopped || options.signal?.aborted || this.targets.get(key) !== entry) return;
      const observation = this.observation(entry, repository);
      const loopNow = Date.now();
      if (isConditional) {
        const since = options.ifUnresolvedSince!;
        if ((observation.lastSuccessFreshAfter ?? 0) >= since) continue;
        if ((observation.refreshAt ?? 0) >= since
          || (observation.running !== undefined && (observation.runningFreshAfter ?? 0) >= since)) {
          observation.retryOnFailureSince = Math.max(observation.retryOnFailureSince ?? 0, since);
          continue;
        }
        observation.refreshAt = loopNow;
      } else if (immediateSince !== undefined) {
        if (observation.refreshAt === undefined && !observation.running) continue;
      } else if (observation.running || (observation.failures > 0
        ? observation.retryAt > loopNow
        : observation.result && ((observation.result.pullRequest?.state !== "open" && !options.active)
          || loopNow - observation.checkedAt < PERIODIC_REFRESH_MS))) {
        continue;
      }
      this.start(target, key, entry, observation, load);
      await observation.running;
    }
  }

  async retainActiveTargets(visit: (active: Set<string>) => Promise<void>, signal: AbortSignal): Promise<void> {
    const previous = [...this.targets];
    const active = new Set<string>();
    await visit(active);
    if (signal.aborted) return;
    for (const [key, entry] of previous) {
      if (!active.has(key) && this.targets.get(key) === entry) {
        this.targets.delete(key);
        this.publishRemoval(entry);
      }
    }
  }

  remember(target: ChatPullRequestTarget, repository: string | null, result: ChatPullRequestRead): void {
    if (this.stopped) return;
    const key = pullRequestTargetKey(target.ownerId, target.chatId);
    const entry = this.entry(key, target);
    this.commitRead(entry, this.observation(entry, repository), result);
  }

  syncPullRequestState(
    ownerId: string,
    repository: string,
    number: number,
    state: ChatPullRequest["state"],
  ): void {
    if (this.stopped) return;
    const expectedPath = `/${repository.toLowerCase()}/pull/${number}`;
    const matchesPullRequest = (pr: ChatPullRequest | null | undefined): pr is ChatPullRequest => {
      if (!pr || pr.number !== number) return false;
      try {
        const parsed = new URL(pr.url);
        return parsed.hostname.toLowerCase() === "github.com"
          && parsed.pathname.toLowerCase() === expectedPath;
      } catch {
        return false;
      }
    };

    const now = Date.now();
    for (const entry of this.targets.values()) {
      if (entry.ownerId !== ownerId) continue;
      for (const observation of entry.observations.values()) {
        const currentPr = observation.result?.pullRequest;
        if (!matchesPullRequest(currentPr) || currentPr.state === state) {
          continue;
        }
        observation.checkedAt = now;
        this.publishResult(entry, observation, {
          ...observation.result!,
          pullRequest: { ...currentPr, state },
        });
      }
    }

    for (const probe of this.probes.values()) {
      const currentPr = probe.result?.pullRequest;
      if (matchesPullRequest(currentPr) && currentPr.state !== state) {
        probe.result = {
          ...probe.result!,
          pullRequest: { ...currentPr, state },
        };
      }
    }
  }

  runOnHost<T>(hostKey: string, run: () => Promise<T>): Promise<T> {
    if (this.stopped || this.queue.length >= MAX_QUEUED) {
      return Promise.reject(new DomainError("chat_repository_read_failed", "The pull request lookup queue is unavailable."));
    }
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        hostKey,
        run: async () => { try { resolve(await run()); } catch (error) { reject(error); } },
        cancel: () => reject(new DomainError("chat_repository_read_failed", "The pull request lookup was stopped.")),
      });
      this.drain();
    });
  }

  async probe(key: string, freshAfter: number, read: () => Promise<ChatPullRequest | null>): Promise<ProbeResult> {
    const previous = this.probes.get(key);
    if (previous?.running) {
      if (previous.startedAt >= freshAfter || !Number.isFinite(freshAfter)) return previous.running;
      await previous.running.catch(() => undefined);
      return this.probe(key, freshAfter, read);
    }
    if (previous?.result && previous.startedAt >= freshAfter) return previous.result;
    const probe: Probe = { startedAt: Date.now() };
    const version = ++this.probeVersion;
    const pending = read().then((pullRequest) => {
      probe.result = { pullRequest, version };
      return probe.result;
    }).finally(() => {
      probe.running = undefined;
      if (!probe.result && this.probes.get(key) === probe) this.probes.delete(key);
    });
    probe.running = pending;
    this.probes.delete(key);
    this.probes.set(key, probe);
    if (this.probes.size > MAX_PROBES) {
      for (const [oldKey, old] of this.probes) {
        if (!old.running) { this.probes.delete(oldKey); break; }
      }
    }
    return pending;
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    for (const job of this.queue.splice(0)) job.cancel();
    await Promise.all(this.active);
    this.targets.clear();
    this.probes.clear();
  }

  private entry(key: string, { association, ownerId, chatId }: ChatPullRequestTarget): TargetEntry {
    const previous = this.targets.get(key);
    if (previous?.association === association) return previous;
    const entry = { association, ownerId, chatId, observations: new Map<string | null, Observation>() };
    this.targets.set(key, entry);
    if (previous) this.publishRemoval(previous);
    return entry;
  }

  private publishRemoval(entry: TargetEntry): void {
    if (this.entryHasPullRequests(entry)) {
      chatPullRequestEvents.emit({ type: "chat.pull-requests", chatId: entry.chatId }, { userId: entry.ownerId });
    }
  }

  private entryHasPullRequests(entry: TargetEntry | undefined): boolean {
    for (const observation of entry?.observations.values() ?? []) {
      if (observation.result?.pullRequest) return true;
    }
    return false;
  }

  private observation(entry: TargetEntry, repository: string | null): Observation {
    let result = entry.observations.get(repository);
    if (!result) {
      result = { repository, checkedAt: 0, failures: 0, retryAt: 0 };
      entry.observations.set(repository, result);
    }
    return result;
  }

  private start(target: ChatPullRequestTarget, key: string, entry: TargetEntry, observation: Observation, load: Load): void {
    if (this.stopped || observation.running) return;
    const queuedRefreshAt = observation.refreshAt;
    let runFreshAfter = queuedRefreshAt ?? Date.now() - COALESCE_MS;
    let retryableFailure = false;
    observation.runningFreshAfter = runFreshAfter;
    const run = this.runOnHost(target.hostKey, async () => {
      if (this.targets.get(key) !== entry) return null;
      const freshAfter = observation.refreshAt ?? Date.now() - COALESCE_MS;
      runFreshAfter = freshAfter;
      observation.runningFreshAfter = freshAfter;
      observation.refreshAt = undefined;
      return load(observation.repository, freshAfter);
    });
    observation.running = run.then((result) => {
      if (result && !this.stopped && this.targets.get(key) === entry) {
        retryableFailure = result.context.pullRequestLookup === "unavailable";
        this.commitRead(entry, observation, result, runFreshAfter);
      }
    }).catch((error: unknown) => {
      if (this.stopped || this.targets.get(key) !== entry) return;
      retryableFailure = true;
      if (observation.refreshAt === queuedRefreshAt) observation.refreshAt = undefined;
      log.warn("Chat pull request refresh unavailable", { chatId: target.chatId, errorType: error instanceof Error ? error.name : "unknown" });
      this.commit(entry, observation, { isGitRepo: false, branch: null, pullRequest: null, pullRequestLookup: "unavailable" }, false);
    }).finally(() => {
      observation.running = undefined;
      observation.runningFreshAfter = undefined;
      if (this.backgroundEnabled && this.targets.get(key) === entry) {
        if (observation.refreshAt === undefined && observation.retryOnFailureSince !== undefined) {
          if (retryableFailure && (observation.lastSuccessFreshAfter ?? 0) < observation.retryOnFailureSince) {
            observation.refreshAt = Date.now();
          }
          observation.retryOnFailureSince = undefined;
        }
        if (observation.refreshAt !== undefined) {
          this.start(target, key, entry, observation, load);
        }
      }
    });
  }

  private commitRead(
    entry: TargetEntry,
    observation: Observation,
    { context, probeKey, probeVersion }: ChatPullRequestRead,
    freshAfter?: number,
  ): void {
    if (probeKey !== undefined && observation.probeKey === probeKey
      && probeVersion !== undefined && probeVersion < (observation.probeVersion ?? 0)) return;
    if (context.pullRequestLookup !== "unavailable" || context.branch !== observation.branch) {
      observation.probeKey = probeKey;
      observation.probeVersion = probeVersion;
    }
    this.commit(entry, observation, context, true, freshAfter);
  }

  private commit(
    target: Pick<TargetEntry, "ownerId" | "chatId">,
    observation: Observation,
    result: ChatRepositoryContext,
    branchKnown = true,
    freshAfter?: number,
  ): void {
    const sameBranch = !branchKnown || observation.branch === undefined || result.branch === observation.branch;
    if (branchKnown) observation.branch = result.branch;
    observation.checkedAt = Date.now();
    if (result.pullRequestLookup === "unavailable") {
      observation.failures++;
      observation.retryAt = observation.checkedAt + Math.min(30_000 * 2 ** (observation.failures - 1), MAX_RETRY_MS);
      if (!sameBranch || !observation.result) {
        this.publishResult(target, observation, result);
      }
      return;
    }
    if (freshAfter !== undefined) {
      observation.lastSuccessFreshAfter = Math.max(observation.lastSuccessFreshAfter ?? 0, freshAfter);
      if (observation.retryOnFailureSince !== undefined && observation.lastSuccessFreshAfter >= observation.retryOnFailureSince) {
        observation.retryOnFailureSince = undefined;
      }
    }
    observation.failures = 0;
    observation.retryAt = 0;
    this.publishResult(target, observation, result);
  }

  private publishResult(target: Pick<TargetEntry, "ownerId" | "chatId">, observation: Observation, result: ChatRepositoryContext): void {
    const before = observation.result?.pullRequest;
    const after = result.pullRequest;
    observation.result = result;
    if (before?.state !== after?.state || before?.number !== after?.number || before?.url !== after?.url) {
      chatPullRequestEvents.emit({
        type: "chat.pull-requests",
        chatId: target.chatId,
        ...(after?.state === "merged" && before?.state !== "merged" ? { merged: true } : {}),
      }, { userId: target.ownerId });
    }
  }

  private drain(): void {
    while (this.active.size < MAX_RUNNING) {
      const index = this.queue.findIndex(({ hostKey }) => (this.runningByHost.get(hostKey) ?? 0) < MAX_PER_HOST);
      if (index < 0) break;
      const job = this.queue.splice(index, 1)[0]!;
      const { hostKey } = job;
      this.runningByHost.set(hostKey, (this.runningByHost.get(hostKey) ?? 0) + 1);
      const active = job.run().finally(() => {
        this.active.delete(active);
        const remaining = (this.runningByHost.get(hostKey) ?? 1) - 1;
        if (remaining === 0) this.runningByHost.delete(hostKey);
        else this.runningByHost.set(hostKey, remaining);
        this.drain();
      });
      this.active.add(active);
    }
  }
}

export const chatPullRequestCache = new ChatPullRequestCache();
