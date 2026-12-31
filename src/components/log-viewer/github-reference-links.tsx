import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type Ref,
} from "react";
import type {
  GitHubReferenceMetadata,
  GitHubReferenceQueryKind,
  GitHubReferenceResolution,
  GitHubReferenceState,
} from "@/contracts/schemas/github-references";
import {
  ISSUE_STATE_COLORS,
  IssueIcon,
  PULL_REQUEST_STATE_COLORS,
  PullRequestIcon,
  WORKFLOW_RUN_STATE_COLORS,
  WorkflowRunIcon,
} from "../common/Icons";
import { findGitHubReferences } from "./github-reference-parser";
import { githubReferencesStore } from "./github-references-store";
import { renderRevealedText } from "./streaming-text";

export interface GitHubReferenceContextValue {
  chatId: string;
  /** Per-chat scope for bare `#123` references, default repository, and cooldowns. */
  chatScopeKey: string;
  /** Workspace-shared scope (when available) for explicitly qualified `owner/repo#123` references on the same host. */
  explicitScopeKey: string;
}

const GitHubReferenceContext = createContext<GitHubReferenceContextValue | null>(null);

export function GitHubReferenceProvider({
  chatId,
  workspaceId,
  children,
}: {
  chatId?: string;
  workspaceId?: string;
  children: ReactNode;
}) {
  const value = useMemo<GitHubReferenceContextValue | null>(() => {
    if (!chatId) return null;
    const chatScopeKey = `chat:${chatId}`;
    return {
      chatId,
      chatScopeKey,
      explicitScopeKey: workspaceId ? `workspace:${workspaceId}` : chatScopeKey,
    };
  }, [chatId, workspaceId]);

  return (
    <GitHubReferenceContext.Provider value={value}>
      {children}
    </GitHubReferenceContext.Provider>
  );
}

export function useGitHubReferenceContext(): GitHubReferenceContextValue | null {
  return useContext(GitHubReferenceContext);
}

export function useGitHubReferenceVisibility(enabled: boolean): {
  ref: (node: HTMLElement | null) => void;
  visible: boolean;
} {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const [visible, setVisible] = useState(() => !enabled || typeof IntersectionObserver === "undefined");

  useEffect(() => {
    if (!enabled) {
      setVisible(true);
      return;
    }
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    if (!element) {
      setVisible(false);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (entry) {
          setVisible(entry.isIntersecting);
        }
      },
      { rootMargin: "120px 0px" },
    );
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, [enabled, element]);

  return { ref: setElement, visible };
}

const NOOP_SUBSCRIBE = () => () => {};
const NULL_SNAPSHOT = () => null;

export function useGitHubReference(
  repository: string | null,
  number: number,
  deferred = false,
  kind: GitHubReferenceQueryKind = "issue_or_pr",
): GitHubReferenceResolution | null {
  const context = useContext(GitHubReferenceContext);
  const chatId = context?.chatId ?? null;
  const chatScopeKey = context?.chatScopeKey ?? null;
  const explicitScopeKey = context?.explicitScopeKey ?? null;

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!chatScopeKey || !explicitScopeKey) return () => {};
      return githubReferencesStore.subscribe(
        chatScopeKey,
        explicitScopeKey,
        repository,
        number,
        onStoreChange,
        kind,
      );
    },
    [chatScopeKey, explicitScopeKey, repository, number, kind],
  );

  const getSnapshot = useCallback(
    () => (chatScopeKey && explicitScopeKey
      ? githubReferencesStore.getSnapshot(chatScopeKey, explicitScopeKey, repository, number, kind)
      : null),
    [chatScopeKey, explicitScopeKey, repository, number, kind],
  );

  const resolution = useSyncExternalStore(
    chatScopeKey && explicitScopeKey ? subscribe : NOOP_SUBSCRIBE,
    chatScopeKey && explicitScopeKey ? getSnapshot : NULL_SNAPSHOT,
    NULL_SNAPSHOT,
  );

  useEffect(() => {
    if (!chatId || !chatScopeKey || !explicitScopeKey || deferred) {
      return;
    }
    return githubReferencesStore.request(
      chatId,
      chatScopeKey,
      explicitScopeKey,
      repository,
      number,
      kind,
    );
  }, [chatId, chatScopeKey, explicitScopeKey, repository, number, kind, deferred]);

  return resolution;
}

function formatStateLabel(kind: GitHubReferenceMetadata["kind"], state: GitHubReferenceState): string {
  switch (state) {
    case "open":
      return "open";
    case "draft":
      return "draft";
    case "merged":
      return "merged";
    case "completed":
      return "closed as completed";
    case "not_planned":
      return "closed as not planned";
    case "closed":
      return kind === "pr" ? "closed" : "closed";
    case "queued":
      return "queued";
    case "in_progress":
      return "in progress";
    case "success":
      return "succeeded";
    case "failure":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "skipped":
      return "skipped";
  }
}

export function GitHubReferenceStateIcon({
  kind,
  state,
}: {
  kind: GitHubReferenceMetadata["kind"];
  state: GitHubReferenceState;
}) {
  if (kind === "run") {
    const runState = state === "queued"
      || state === "in_progress"
      || state === "success"
      || state === "failure"
      || state === "cancelled"
      || state === "skipped"
      ? state
      : "queued";
    return (
      <WorkflowRunIcon
        state={runState}
        size="h-[0.95em] w-[0.95em] shrink-0"
        className={WORKFLOW_RUN_STATE_COLORS[runState]}
      />
    );
  }
  if (kind === "pr") {
    const prState = state === "open" || state === "draft" || state === "merged" || state === "closed"
      ? state
      : "open";
    return (
      <PullRequestIcon
        state={prState}
        size="h-[0.95em] w-[0.95em] shrink-0"
        className={PULL_REQUEST_STATE_COLORS[prState]}
      />
    );
  }
  const issueState = state === "open" || state === "completed" || state === "not_planned" || state === "closed"
    ? state
    : "open";
  return (
    <IssueIcon
      state={issueState}
      size="h-[0.95em] w-[0.95em] shrink-0"
      className={ISSUE_STATE_COLORS[issueState]}
    />
  );
}

export function GitHubReferenceLink({
  item,
  showRepository,
  hrefOverride,
  customLabel,
  linkRef,
}: {
  item: GitHubReferenceMetadata;
  showRepository: boolean;
  hrefOverride?: string;
  customLabel?: ReactNode;
  linkRef?: Ref<HTMLAnchorElement>;
}) {
  const stateLabel = formatStateLabel(item.kind, item.state);
  const kindLabel = item.kind === "pr"
    ? "Pull request"
    : item.kind === "run"
      ? "Workflow run"
      : "Issue";
  const identifier = item.kind === "run"
    ? (showRepository ? item.repository : `run #${item.number}`)
    : (showRepository ? `${item.repository}#${item.number}` : `#${item.number}`);
  const fullLabel = item.kind === "run"
    ? `${kindLabel} ${item.repository} #${item.number} (${stateLabel}): ${item.title}`
    : `${kindLabel} ${item.repository}#${item.number} (${stateLabel}): ${item.title}`;

  return (
    <a
      ref={linkRef}
      href={hrefOverride ?? item.url}
      target="_blank"
      rel="noopener noreferrer"
      title={fullLabel}
      aria-label={customLabel !== undefined ? undefined : fullLabel}
      data-github-reference-kind={item.kind}
      data-github-reference-state={item.state}
      className="clanky-gh-ref"
    >
      <GitHubReferenceStateIcon kind={item.kind} state={item.state} />
      {customLabel !== undefined ? (
        <span className="clanky-gh-ref-custom">{customLabel}</span>
      ) : (
        <>
          <span className="clanky-gh-ref-id">{identifier}</span>
          <span className="clanky-gh-ref-sep" aria-hidden="true">·</span>
          <span className="clanky-gh-ref-title">{item.title}</span>
        </>
      )}
    </a>
  );
}

export const GitHubReferenceChip = memo(function GitHubReferenceChip({
  kind = "issue_or_pr",
  repository,
  number,
  rawText,
  overrideUrl,
  deferred = false,
  offset,
  revealFrom,
  fallback,
}: {
  kind?: GitHubReferenceQueryKind;
  repository: string | null;
  number: number;
  rawText: string;
  overrideUrl?: string;
  deferred?: boolean;
  offset?: number;
  revealFrom?: number;
  fallback?: ReactNode;
}) {
  const isRun = kind === "run";
  const { ref: visibilityRef, visible } = useGitHubReferenceVisibility(isRun);
  const resolution = useGitHubReference(repository, number, deferred || (isRun && !visible), kind);

  if (resolution?.status === "found") {
    return (
      <GitHubReferenceLink
        linkRef={isRun ? visibilityRef : undefined}
        item={resolution.item}
        showRepository={repository !== null}
        hrefOverride={overrideUrl}
      />
    );
  }

  const content = fallback !== undefined
    ? fallback
    : (offset !== undefined && revealFrom !== undefined
      ? renderRevealedText(rawText, offset, revealFrom)
      : rawText);

  if (isRun) {
    return <span ref={visibilityRef} className="inline">{content}</span>;
  }
  return <>{content}</>;
});

export function splitPlainTextGitHubReferenceParts({
  content,
  revealFrom,
  offset,
  deferTrailing = false,
}: {
  content: string;
  revealFrom?: number;
  offset?: number;
  deferTrailing?: boolean;
}): ReactNode[] {
  const matches = findGitHubReferences(content);
  if (matches.length === 0) {
    if (offset !== undefined && revealFrom !== undefined) {
      return [renderRevealedText(content, offset, revealFrom)];
    }
    return [content];
  }

  const result: ReactNode[] = [];
  let cursor = 0;

  for (const match of matches) {
    if (match.start > cursor) {
      const segment = content.slice(cursor, match.start);
      result.push(
        offset !== undefined && revealFrom !== undefined
          ? renderRevealedText(segment, offset + cursor, revealFrom)
          : segment,
      );
    }

    const deferred = deferTrailing && match.end === content.length;
    result.push(
      <GitHubReferenceChip
        key={`ghref-${match.start}-${match.rawText}`}
        kind={match.kind}
        repository={match.repository}
        number={match.number}
        rawText={match.rawText}
        overrideUrl={match.overrideUrl}
        deferred={deferred}
        offset={offset !== undefined ? offset + match.start : undefined}
        revealFrom={revealFrom}
      />,
    );

    cursor = match.end;
  }

  if (cursor < content.length) {
    const tail = content.slice(cursor);
    result.push(
      offset !== undefined && revealFrom !== undefined
        ? renderRevealedText(tail, offset + cursor, revealFrom)
        : tail,
    );
  }

  return result;
}
