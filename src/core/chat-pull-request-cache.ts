import { createLogger } from "@pablozaiden/webapp/server";
import type { ChatPullRequest, ChatRepositoryContext } from "@/shared/chat";
import { DomainError } from "../domain/domain-error";
import { SimpleEventEmitter } from "./event-emitter";

const log = createLogger("core:chat-pull-requests");
const MAX_PROBES = 1_000;
const MAX_QUEUED = 200;
const MAX_RUNNING = 8;
const MAX_PER_HOST = 2;
const PERIODIC_REFRESH_MS = 3 * 60_000;
const MAX_RETRY_MS = 15 * 60_000;
const COALESCE_MS = 10_000;

export interface ChatPullRequestChange {
  type: "chat.pull-requests";
  chatId: string;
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
    options: { active?: boolean; immediate?: boolean; signal?: AbortSignal },
  ): Promise<void> {
    if (!this.backgroundEnabled || this.stopped || options.signal?.aborted) return;
    const key = pullRequestTargetKey(target.ownerId, target.chatId);
    const entry = this.entry(key, target);
    for (const repository of target.repositories) {
      if (!this.backgroundEnabled || this.stopped || options.signal?.aborted || this.targets.get(key) !== entry) return;
      const observation = this.observation(entry, repository);
      const now = Date.now();
      if (options.immediate) {
        observation.refreshAt = now;
      } else if (observation.running || (observation.failures > 0
        ? observation.retryAt > now
        : observation.result && ((observation.result.pullRequest?.state !== "open" && !options.active)
          || now - observation.checkedAt < PERIODIC_REFRESH_MS))) {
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
    const run = this.runOnHost(target.hostKey, async () => {
      if (this.targets.get(key) !== entry) return null;
      const freshAfter = observation.refreshAt ?? Date.now() - COALESCE_MS;
      observation.refreshAt = undefined;
      return load(observation.repository, freshAfter);
    });
    observation.running = run.then((result) => {
      if (result && !this.stopped && this.targets.get(key) === entry) this.commitRead(entry, observation, result);
    }).catch((error: unknown) => {
      if (this.stopped || this.targets.get(key) !== entry) return;
      if (observation.refreshAt === queuedRefreshAt) observation.refreshAt = undefined;
      log.warn("Chat pull request refresh unavailable", { chatId: target.chatId, errorType: error instanceof Error ? error.name : "unknown" });
      this.commit(entry, observation, { isGitRepo: false, branch: null, pullRequest: null, pullRequestLookup: "unavailable" }, false);
    }).finally(() => {
      observation.running = undefined;
      if (this.backgroundEnabled && observation.refreshAt !== undefined && this.targets.get(key) === entry) {
        this.start(target, key, entry, observation, load);
      }
    });
  }

  private commitRead(entry: TargetEntry, observation: Observation, { context, probeKey, probeVersion }: ChatPullRequestRead): void {
    if (probeKey !== undefined && observation.probeKey === probeKey
      && probeVersion !== undefined && probeVersion < (observation.probeVersion ?? 0)) return;
    if (context.pullRequestLookup !== "unavailable" || context.branch !== observation.branch) {
      observation.probeKey = probeKey;
      observation.probeVersion = probeVersion;
    }
    this.commit(entry, observation, context);
  }

  private commit(target: Pick<TargetEntry, "ownerId" | "chatId">, observation: Observation, result: ChatRepositoryContext, branchKnown = true): void {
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
    observation.failures = 0;
    observation.retryAt = 0;
    this.publishResult(target, observation, result);
  }

  private publishResult(target: Pick<TargetEntry, "ownerId" | "chatId">, observation: Observation, result: ChatRepositoryContext): void {
    const before = observation.result?.pullRequest;
    const after = result.pullRequest;
    observation.result = result;
    if (before?.state !== after?.state || before?.number !== after?.number || before?.url !== after?.url) {
      chatPullRequestEvents.emit({ type: "chat.pull-requests", chatId: target.chatId }, { userId: target.ownerId });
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
