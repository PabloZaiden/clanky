import { useEffect, useLayoutEffect, useRef } from "react";
import { useLiveQuery, useToast } from "@pablozaiden/webapp/web";
import type { ChatRepositoryContext } from "@/contracts";
import { CLANKY_REALTIME_RESOURCES } from "@/shared";
import { apiRequest } from "../../lib/api-client";
import { SNAPSHOT_REQUEST_TIMEOUT_MS } from "../../lib/request-lifecycle";
import { PULL_REQUEST_STATE_COLORS, PullRequestIcon } from "../common/Icons";
import { githubReferencesStore } from "../log-viewer/github-references-store";
import { writeTextToClipboard } from "../../utils/clipboard";

export function ChatRepositorySection({
  chatId,
  selectedRepository,
  onRegisterRefresh,
}: {
  chatId: string;
  selectedRepository?: string;
  onRegisterRefresh?: (refresh: (() => Promise<void>) | null) => void;
}) {
  const toast = useToast();
  const query = useLiveQuery<ChatRepositoryContext>({
    load: (signal) => apiRequest<ChatRepositoryContext>(
      `/api/chats/${encodeURIComponent(chatId)}/repository-context${selectedRepository
        ? `?${new URLSearchParams({ repository: selectedRepository })}` : ""}`,
      {
        signal: AbortSignal.any([signal, AbortSignal.timeout(SNAPSHOT_REQUEST_TIMEOUT_MS)]),
        action: "Read chat repository context",
      },
    ),
    deps: [chatId, selectedRepository],
    realtime: {
      resources: ["chats", CLANKY_REALTIME_RESOURCES.chatPullRequests],
      targets: { chatId },
    },
  });
  const { refresh } = query;
  useEffect(() => {
    if (!onRegisterRefresh) return;
    onRegisterRefresh(async () => {
      await refresh();
    });
    return () => {
      onRegisterRefresh(null);
    };
  }, [onRegisterRefresh, refresh]);
  const repository = query.data;
  const lastSyncedPullRequestRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    const pr = repository?.pullRequest;
    if (!pr) {
      lastSyncedPullRequestRef.current = null;
      return;
    }
    const signature = `${pr.url.toLowerCase()}\0${pr.state}`;
    if (lastSyncedPullRequestRef.current === signature) {
      return;
    }
    lastSyncedPullRequestRef.current = signature;
    githubReferencesStore.syncPullRequests([pr]);
  }, [repository?.pullRequest]);
  async function copyBranch(): Promise<void> {
    if (!repository?.branch) return;
    try {
      await writeTextToClipboard(repository.branch);
      toast.success("Copied branch name");
    } catch (error) {
      toast.error(`Failed to copy branch name: ${String(error)}`);
    }
  }

  const details = repository && repository.isGitRepo ? (
    <>
      {repository.branch ? (
        <button
          type="button"
          className={`-my-1 min-w-0 py-1 font-medium text-[var(--wapp-text)] hover:underline ${
            selectedRepository
              ? "mr-auto text-left font-mono [overflow-wrap:anywhere]"
              : "truncate text-right"
          }`}
          title={repository.branch}
          aria-label={`Copy branch ${repository.branch}`}
          onClick={() => void copyBranch()}
        >
          {repository.branch}
        </button>
      ) : (
        <span className={`font-medium text-[var(--wapp-text)] ${selectedRepository ? "mr-auto" : "min-w-0 truncate"}`}>
          Detached HEAD
        </span>
      )}
      {repository.hasChanges !== undefined ? (
        <span className="shrink-0 whitespace-nowrap text-xs">
          {repository.hasChanges ? "Uncommitted changes" : "Clean"}
        </span>
      ) : null}
      {repository.pullRequestLookup === "found" && repository.pullRequest ? (
        <a
          href={repository.pullRequest.url}
          target="_blank"
          rel="noopener noreferrer"
          className="-my-1 flex shrink-0 self-center items-center gap-1 py-1 whitespace-nowrap font-medium text-[var(--wapp-primary)] hover:underline"
          title={`Pull request #${repository.pullRequest.number} (${repository.pullRequest.state})`}
          aria-label={`Pull request #${repository.pullRequest.number}, ${repository.pullRequest.state}`}
        >
          <PullRequestIcon state={repository.pullRequest.state} className={PULL_REQUEST_STATE_COLORS[repository.pullRequest.state]} />
          #{repository.pullRequest.number}
        </a>
      ) : repository.pullRequestLookup === "unavailable" ? (
        <span className="shrink-0 whitespace-nowrap text-xs" role="status" title={repository.message ?? "Pull request lookup unavailable."} aria-label="Pull request lookup unavailable">PR unavailable</span>
      ) : null}
    </>
  ) : null;

  return (
    <div
      className={`flex min-w-0 items-baseline text-sm text-[var(--wapp-muted)] ${
        selectedRepository ? "flex-wrap gap-x-2 gap-y-1" : "justify-between gap-3"
      }`}
    >
      {query.error ? (
        <p role="status">{selectedRepository ? String(query.error) : "Repository lookup unavailable."}</p>
      ) : !repository ? (
        <p>Loading repository…</p>
      ) : !repository.isGitRepo ? (
        <p>Not a Git repository.</p>
      ) : selectedRepository ? (
        details
      ) : (
        <>
          <span className="shrink-0 whitespace-nowrap">Branch</span>
          <span className="flex min-w-0 items-baseline justify-end gap-x-2">{details}</span>
        </>
      )}
    </div>
  );
}
