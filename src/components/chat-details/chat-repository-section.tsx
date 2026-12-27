import { useLiveQuery, useToast } from "@pablozaiden/webapp/web";
import type { ChatRepositoryContext } from "@/contracts";
import { apiRequest } from "../../lib/api-client";
import { SNAPSHOT_REQUEST_TIMEOUT_MS } from "../../lib/request-lifecycle";
import { PULL_REQUEST_STATE_COLORS, PullRequestIcon } from "../common/Icons";
import { writeTextToClipboard } from "../../utils/clipboard";

export function ChatRepositorySection({ chatId, selectedRepository }: { chatId: string; selectedRepository?: string }) {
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
    realtime: { resources: ["chats"], targets: { chatId } },
  });
  const repository = query.data;
  async function copyBranch(): Promise<void> {
    if (!repository?.branch) return;
    try {
      await writeTextToClipboard(repository.branch);
      toast.success("Copied branch name");
    } catch (error) {
      toast.error(`Failed to copy branch name: ${String(error)}`);
    }
  }

  return (
    <div className={`flex min-h-11 min-w-0 items-center gap-2 text-sm text-[var(--wapp-muted)] ${selectedRepository ? "flex-wrap" : ""}`}>
      {query.error ? (
        <p role="status">{selectedRepository ? String(query.error) : "Repository lookup unavailable."}</p>
      ) : !repository ? (
        <p>Loading repository…</p>
      ) : !repository.isGitRepo ? (
        <p>Not a Git repository.</p>
      ) : (
        <>
          {!selectedRepository && <span className="mr-auto shrink-0 whitespace-nowrap text-base text-[var(--wapp-text)]">Branch</span>}
          {repository.branch ? (
            <button
              type="button"
              className={`min-h-11 min-w-0 text-left hover:underline ${
                selectedRepository ? "mr-auto font-mono [overflow-wrap:anywhere]" : "truncate"
              }`}
              title={repository.branch}
              aria-label={`Copy branch ${repository.branch}`}
              onClick={() => void copyBranch()}
            >
              {repository.branch}
            </button>
          ) : <span className={selectedRepository ? "mr-auto" : "min-w-0 truncate"}>Detached HEAD</span>}
          {repository.hasChanges !== undefined ? <span className="shrink-0 whitespace-nowrap">{repository.hasChanges ? "Uncommitted changes" : "Clean"}</span> : null}
          {repository.pullRequestLookup === "found" && repository.pullRequest ? (
            <a
              href={repository.pullRequest.url}
              target="_blank"
              rel="noopener noreferrer"
              className="flex min-h-11 shrink-0 items-center gap-1 whitespace-nowrap text-[var(--wapp-primary)] hover:underline"
              title={`Pull request #${repository.pullRequest.number} (${repository.pullRequest.state})`}
              aria-label={`Pull request #${repository.pullRequest.number}, ${repository.pullRequest.state}`}
            >
              <PullRequestIcon state={repository.pullRequest.state} className={PULL_REQUEST_STATE_COLORS[repository.pullRequest.state]} />
              #{repository.pullRequest.number}
            </a>
          ) : repository.pullRequestLookup === "unavailable" ? (
            <span className="shrink-0 whitespace-nowrap" role="status" title={repository.message ?? "Pull request lookup unavailable."} aria-label="Pull request lookup unavailable">PR unavailable</span>
          ) : null}
        </>
      )}
    </div>
  );
}
