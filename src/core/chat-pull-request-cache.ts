import { createLogger } from "@pablozaiden/webapp/server";
import { OPEN_CHAT_PULL_REQUEST_REFRESH_MS, type ChatPullRequest, type ChatPullRequestSnapshot, type ChatRepositoryContext } from "@/shared/chat";
import { DomainError } from "../domain/domain-error";
import { SimpleEventEmitter } from "./event-emitter";

const log = createLogger("core:chat-pull-requests");
const MAX_TARGETS = 500;
const MAX_PROBES = 1_000;
const MAX_QUEUED = 200;
const MAX_RUNNING = 8;
const MAX_PER_HOST = 2;
const MISSES_MS = 30 * 60_000;
const TERMINAL_MS = 15 * 60_000;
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
  privateTarget: boolean;
  repositories: readonly (string | null)[];
}

type Repository = ChatPullRequestSnapshot["repositories"][number];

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
  checkedOpen?: boolean;
  failures: number;
  retryAt: number;
  running?: Promise<ChatPullRequestRead | null>;
  turnAt?: number;
}

interface TargetEntry {
  ownerId: string;
  chatId: string;
  association: string;
  privateTarget: boolean;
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

function project(observation: Observation): Repository {
  return {
    repository: observation.repository,
    lookup: observation.result?.pullRequestLookup ?? "pending",
    pullRequest: observation.result?.pullRequest ?? null,
  };
}

function sameResult(a: Repository, b: Repository): boolean {
  return a.lookup === b.lookup && a.pullRequest?.state === b.pullRequest?.state
    && a.pullRequest?.number === b.pullRequest?.number && a.pullRequest?.url === b.pullRequest?.url;
}

function needsOpenRefresh(observation: Observation): boolean {
  // An alias may report a terminal result before this checkout has rechecked its branch.
  return observation.checkedOpen === true || observation.result?.pullRequest?.state === "open";
}

export class ChatPullRequestCache {
  private readonly targets = new Map<string, TargetEntry>();
  private readonly probes = new Map<string, Probe>();
  private readonly queue: Job[] = [];
  private readonly active = new Set<Promise<void>>();
  private readonly runningByHost = new Map<string, number>();
  private probeVersion = 0;
  private stopped = false;

  wasRequested(ownerId: string, chatId: string, privateTarget = false): boolean {
    const entry = this.targets.get(JSON.stringify([ownerId, chatId]));
    return entry !== undefined && (!privateTarget || entry.privateTarget);
  }

  snapshot(
    target: ChatPullRequestTarget,
    refresh: "none" | "stale" | "open" | "turn",
    load: Load,
  ): ChatPullRequestSnapshot {
    const key = JSON.stringify([target.ownerId, target.chatId]);
    const entry = this.entry(key, target);
    for (const repository of target.repositories) {
      const observation = this.observation(entry, repository);
      const open = needsOpenRefresh(observation);
      if (refresh === "none" || (refresh === "open" && observation.result && !open)) continue;
      const now = Date.now();
      if (refresh === "turn") {
        observation.turnAt = now;
      } else {
        const pr = observation.result?.pullRequest;
        const ttl = open ? OPEN_CHAT_PULL_REQUEST_REFRESH_MS : pr ? TERMINAL_MS : MISSES_MS;
        if (observation.retryAt > now || (observation.checkedAt !== 0 && observation.failures === 0 && now - observation.checkedAt < ttl)) continue;
      }
      this.start(target, key, entry, observation, load);
    }
    const observations = target.repositories.map((repo) => this.observation(entry, repo));
    const now = Date.now();
    const nextOpenRefreshInMs = Math.min(...observations
      .filter(needsOpenRefresh)
      .map(({ running, retryAt, checkedAt, failures }) => running
        ? OPEN_CHAT_PULL_REQUEST_REFRESH_MS
        : Math.max(1_000, (failures > 0 ? retryAt : checkedAt + OPEN_CHAT_PULL_REQUEST_REFRESH_MS) - now)));
    return {
      chatId: target.chatId,
      repositories: observations.map(project),
      ...(Number.isFinite(nextOpenRefreshInMs) ? { nextOpenRefreshInMs } : {}),
    };
  }

  remember(target: ChatPullRequestTarget, repository: string | null, result: ChatPullRequestRead): void {
    if (this.stopped) return;
    const key = JSON.stringify([target.ownerId, target.chatId]);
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

  private entry(key: string, { association, privateTarget, ownerId, chatId }: ChatPullRequestTarget): TargetEntry {
    const previous = this.targets.get(key);
    const entry = previous?.association === association ? previous : { association, privateTarget, ownerId, chatId, observations: new Map() };
    this.targets.delete(key);
    this.targets.set(key, entry);
    if (this.targets.size > MAX_TARGETS) {
      const oldest = this.targets.keys().next().value;
      if (oldest !== undefined) this.targets.delete(oldest);
    }
    return entry;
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
    const queuedTurnAt = observation.turnAt;
    const run = this.runOnHost(target.hostKey, async () => {
      if (this.targets.get(key) !== entry) return null;
      const freshAfter = observation.turnAt ?? Date.now() - COALESCE_MS;
      observation.turnAt = undefined;
      return load(observation.repository, freshAfter);
    });
    observation.running = run;
    void run.then((result) => {
      if (result && !this.stopped && this.targets.get(key) === entry) this.commitRead(entry, observation, result);
    }).catch((error: unknown) => {
      if (this.stopped || this.targets.get(key) !== entry) return;
      if (observation.turnAt === queuedTurnAt) observation.turnAt = undefined;
      log.warn("Chat pull request refresh unavailable", { chatId: target.chatId, errorType: error instanceof Error ? error.name : "unknown" });
      this.commit(entry, observation, { isGitRepo: false, branch: null, pullRequest: null, pullRequestLookup: "unavailable" }, false);
    }).finally(() => {
      observation.running = undefined;
      if (observation.turnAt !== undefined && this.targets.get(key) === entry) {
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
    if (probeKey === undefined || probeVersion === undefined || context.pullRequestLookup === "unavailable") return;
    for (const other of this.targets.values()) {
      if (other.ownerId !== entry.ownerId) continue;
      for (const alias of other.observations.values()) {
        if (alias !== observation && alias.probeKey === probeKey && probeVersion > (alias.probeVersion ?? 0)) {
          alias.probeVersion = probeVersion;
          this.publishResult(other, alias, context);
        }
      }
    }
  }

  private commit(target: Pick<TargetEntry, "ownerId" | "chatId">, observation: Observation, result: ChatRepositoryContext, branchKnown = true): void {
    const sameBranch = !branchKnown || observation.branch === undefined || result.branch === observation.branch;
    if (branchKnown) observation.branch = result.branch;
    observation.checkedAt = Date.now();
    if (result.pullRequestLookup === "unavailable") {
      observation.failures++;
      observation.retryAt = observation.checkedAt + Math.min(30_000 * 2 ** (observation.failures - 1), TERMINAL_MS);
      if (!sameBranch || !observation.result) {
        observation.checkedOpen = false;
        this.publishResult(target, observation, result);
      }
      return;
    }
    observation.checkedOpen = result.pullRequest?.state === "open";
    observation.failures = 0;
    observation.retryAt = 0;
    this.publishResult(target, observation, result);
  }

  private publishResult(target: Pick<TargetEntry, "ownerId" | "chatId">, observation: Observation, result: ChatRepositoryContext): void {
    const before = project(observation);
    observation.result = result;
    if (!sameResult(before, project(observation))) {
      chatPullRequestEvents.emit({ type: "chat.pull-requests", chatId: target.chatId }, { userId: target.ownerId });
    }
  }

  private drain(): void {
    while (this.active.size < MAX_RUNNING) {
      const index = this.queue.findIndex(({ hostKey }) => (this.runningByHost.get(hostKey) ?? 0) < MAX_PER_HOST);
      if (index < 0) break;
      const [job] = this.queue.splice(index, 1);
      if (!job) break;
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
