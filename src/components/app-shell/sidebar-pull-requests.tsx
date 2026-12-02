import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createLogger, useLiveQuery, useWebAppRuntime } from "@pablozaiden/webapp/web";
import { CHAT_PULL_REQUEST_BATCH_LIMIT, OPEN_CHAT_PULL_REQUEST_REFRESH_MS, type Chat, type ChatPullRequest, type ChatPullRequestSnapshot } from "@/shared/chat";
import { CLANKY_REALTIME_RESOURCES } from "@/shared/realtime";
import { getDemoStorage } from "../../client-sdk/demo/storage";
import { useDocumentVisibility } from "../../hooks/useDocumentVisibility";
import { apiRequest } from "../../lib/api-client";
import { isAbortError, SNAPSHOT_REQUEST_TIMEOUT_MS } from "../../lib/request-lifecycle";
import { PULL_REQUEST_STATE_COLORS, PullRequestIcon } from "../common/Icons";

const log = createLogger("sidebar-pull-requests");
const MAX_RETAINED_BADGES = 500;
const EMPTY_DEMAND = new Map<string, string>();
const EMPTY_BADGES = new Map<string, RetainedBadge>();
type Demand = ReadonlyMap<string, string>;
type SidebarDemand = ReturnType<typeof createSidebarDemand>;

interface RetainedBadge {
  association: string;
  repositories: ReadonlyMap<string | null, ChatPullRequest>;
}

interface BatchSnapshot {
  demand: SidebarDemand;
  associations: Demand;
  statuses: ReadonlyMap<string, ChatPullRequestSnapshot>;
  includePrivate: boolean;
  subscription: number;
}

function retainBadges(previous: ReadonlyMap<string, RetainedBadge>, batch: BatchSnapshot): ReadonlyMap<string, RetainedBadge> {
  const badges = new Map(previous);
  for (const [chatId, association] of batch.associations) {
    badges.delete(chatId);
    const snapshot = batch.statuses.get(chatId);
    if (!snapshot) continue;
    const old = previous.get(chatId);
    const repositories = new Map<string | null, ChatPullRequest>();
    for (const { repository, pullRequest, lookup } of snapshot.repositories) {
      const confirmed = pullRequest ?? (old?.association === association && (lookup === "pending" || lookup === "unavailable")
        ? old.repositories.get(repository) : undefined);
      if (confirmed) repositories.set(repository, confirmed);
    }
    if (repositories.size) badges.set(chatId, { association, repositories });
  }
  for (const id of badges.keys()) {
    if (badges.size <= MAX_RETAINED_BADGES) break;
    badges.delete(id);
  }
  return badges;
}

function createSidebarDemand() {
  const rows = new Map<Element, { chatId: string; association: string; visible: boolean }>();
  const listeners = new Set<() => void>();
  let observer: IntersectionObserver | undefined;
  let task: ReturnType<typeof setTimeout> | undefined;
  let snapshot: Demand = EMPTY_DEMAND;
  const update = () => {
    if (task !== undefined) return;
    task = setTimeout(() => {
      task = undefined;
      const desired = new Map([...rows.values()].filter(({ visible }) => visible)
        .map(({ chatId, association }) => [chatId, association] as const));
      const next = new Map([...desired].sort(([left], [right]) => left.localeCompare(right)).slice(0, CHAT_PULL_REQUEST_BATCH_LIMIT));
      if (next.size === snapshot.size && [...next].every(([id, association]) => snapshot.get(id) === association)) return;
      snapshot = next;
      listeners.forEach((listener) => listener());
    }, 40);
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => snapshot,
    observe(element: Element, chatId: string, association: string) {
      observer ??= new IntersectionObserver((entries) => {
        for (const entry of entries) {
          const row = rows.get(entry.target);
          if (row) row.visible = entry.isIntersecting && entry.intersectionRatio > 0;
        }
        update();
      });
      rows.set(element, { chatId, association, visible: false });
      observer.observe(element);
      return () => {
        observer?.unobserve(element);
        rows.delete(element);
        if (rows.size === 0) {
          observer?.disconnect();
          observer = undefined;
        }
        update();
      };
    },
  };
}

const SidebarPullRequests = createContext<{
  demand: SidebarDemand;
  badges: ReadonlyMap<string, RetainedBadge>;
} | null>(null);

function readBatch(ids: readonly string[], includePrivate: boolean, refresh: "none" | "stale" | "open", signal: AbortSignal) {
  const params = new URLSearchParams({ ids: ids.join(","), includePrivate: String(includePrivate), refresh });
  return apiRequest<ChatPullRequestSnapshot[]>(`/api/chats/pull-request-status?${params}`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(SNAPSHOT_REQUEST_TIMEOUT_MS)]),
    action: "Read sidebar pull request status",
  });
}

function nextOpenRefresh(rows: Iterable<ChatPullRequestSnapshot>): number {
  return Math.min(...[...rows].map(({ nextOpenRefreshInMs }) => nextOpenRefreshInMs ?? Infinity));
}

export function SidebarPullRequestProvider({ children, enabled, includePrivate }: {
  children: ReactNode; enabled: boolean; includePrivate: boolean;
}) {
  const { scope, generation, ready } = useWebAppRuntime();
  const active = enabled && getDemoStorage() === undefined && ready;
  const demand = useMemo(createSidebarDemand, [scope, generation]);
  const associations = useSyncExternalStore(demand.subscribe, demand.getSnapshot, () => EMPTY_DEMAND);
  const ids = useMemo(() => [...associations.keys()], [associations]);
  const visible = useDocumentVisibility();
  const subscription = useRef(0);
  const query = useLiveQuery<BatchSnapshot>({
    enabled: active && visible && ids.length > 0,
    deps: [demand, associations, includePrivate],
    realtime: {
      resources: [CLANKY_REALTIME_RESOURCES.chatPullRequests],
      ids,
      trackLastEvent: false,
      onSubscribed: () => { subscription.current++; },
      onError: (error) => log.warn("Sidebar PR status unavailable", { errorType: error.name }),
    },
    load: async (signal, previous) => {
      const currentSubscription = subscription.current;
      const refresh = previous?.associations === associations && previous.includePrivate === includePrivate
        && previous.subscription === currentSubscription ? "none" : "stale";
      const rows = await readBatch(ids, includePrivate, refresh, signal);
      return { demand, associations, includePrivate, subscription: currentSubscription, statuses: new Map(rows.map((row) => [row.chatId, row])) };
    },
  });
  const current = query.data?.demand === demand && query.data.includePrivate === includePrivate ? query.data : undefined;
  const [retained, setRetained] = useState<{
    demand: SidebarDemand;
    includePrivate: boolean;
    badges: ReadonlyMap<string, RetainedBadge>;
  }>();
  const badges = retained?.demand === demand && retained.includePrivate === includePrivate ? retained.badges : EMPTY_BADGES;

  // Changing the observed rows resets the live query, not the last confirmed badges.
  useLayoutEffect(() => {
    setRetained((previous) => {
      const scoped = active && previous?.demand === demand && previous.includePrivate === includePrivate ? previous : undefined;
      if (!active || !current) return scoped;
      return { demand, includePrivate, badges: retainBadges(scoped?.badges ?? EMPTY_BADGES, current) };
    });
  }, [active, current, demand, includePrivate]);

  const refreshSnapshot = query.refresh;
  const openIds = useMemo(() => ids.filter((id) => current?.associations.get(id) === associations.get(id)
    && current?.statuses.get(id)?.nextOpenRefreshInMs !== undefined), [ids, current, associations]);

  useEffect(() => {
    if (!active || !visible || openIds.length === 0 || !current || query.realtimeStatus !== "open") return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const schedule = (next: number) => {
      if (!Number.isFinite(next) || abort.signal.aborted) return;
      timer = setTimeout(() => {
        void readBatch(openIds, includePrivate, "open", abort.signal).then((rows) => {
          if (abort.signal.aborted) return;
          if (rows.length !== openIds.length) void refreshSnapshot();
          schedule(nextOpenRefresh(rows));
        }).catch((error: unknown) => {
          if (abort.signal.aborted || isAbortError(error)) return;
          log.warn("Could not refresh visible pull requests", { errorType: error instanceof Error ? error.name : "unknown" });
          schedule(OPEN_CHAT_PULL_REQUEST_REFRESH_MS);
        });
      }, next);
    };
    schedule(nextOpenRefresh(openIds.flatMap((id) => current.statuses.get(id) ?? [])));
    return () => { clearTimeout(timer); abort.abort(); };
  }, [active, visible, openIds, current, query.realtimeStatus, includePrivate, refreshSnapshot]);

  const value = useMemo(() => ({ demand, badges }), [demand, badges]);
  return <SidebarPullRequests.Provider value={active ? value : null}>{children}</SidebarPullRequests.Provider>;
}

function associationOf(chat: Chat): string {
  const { config, state } = chat;
  const worktree = state.worktree;
  return JSON.stringify([
    config.source, state.session?.binding?.executionHost ?? config.executionHostBinding, config.directory, config.useWorktree,
    state.session?.binding?.directory ?? worktree?.worktreePath ?? config.directory,
    worktree?.worktreePath, worktree?.workingBranch, worktree?.group?.repositories.map(({ name, identity }) => [name, identity]),
  ]);
}

export function SidebarPullRequestBadge({ chat }: { chat: Chat }) {
  const context = useContext(SidebarPullRequests);
  const demand = context?.demand;
  const chatId = chat.config.id;
  const association = associationOf(chat);
  const ref = useCallback((element: HTMLSpanElement | null) => {
    if (element && demand) return demand.observe(element, chatId, association);
  }, [demand, chatId, association]);
  if (!context) return null;
  const badge = context.badges.get(chatId);
  const pullRequests = badge?.association === association
    ? [...new Map([...badge.repositories.values()].map((pr) => [pr.url, pr])).values()]
    : [];
  if (pullRequests.length === 0) return <span ref={ref} className="pointer-events-none absolute h-px w-px" aria-hidden="true" />;
  const first = pullRequests[0]!;
  const counts = (["open", "closed", "merged"] as const).flatMap((state) => {
    const count = pullRequests.filter((pr) => pr.state === state).length;
    return count ? [{ state, count }] : [];
  });
  const label = pullRequests.length === 1 ? `Pull request #${first.number}, ${first.state}`
    : `Pull requests: ${counts.map(({ state, count }) => `${count} ${state}`).join(", ")}`;
  const icon = (state: ChatPullRequest["state"]) => <PullRequestIcon size="h-3 w-3" state={state} className={PULL_REQUEST_STATE_COLORS[state]} />;
  return (
    <span ref={ref} className="inline-flex shrink-0 items-center gap-1" role="img" aria-label={label} title={label}>
      {pullRequests.length === 1 ? <>{icon(first.state)}<small aria-hidden="true">#{first.number}</small></>
        : counts.map(({ state, count }) => <span key={state} className="inline-flex items-center gap-0.5" aria-hidden="true">{icon(state)}<small>{count}</small></span>)}
    </span>
  );
}
