import type { ChatPullRequest } from "@/shared/chat";
import { PULL_REQUEST_STATE_COLORS, PullRequestIcon } from "../common/Icons";

export function SidebarPullRequestBadge({ requests }: { requests: readonly ChatPullRequest[] }) {
  const pullRequests = [...new Map(requests.map((pr) => [pr.url, pr])).values()];
  const first = pullRequests[0];
  if (!first) return null;
  const counts = (["open", "closed", "merged"] as const).flatMap((state) => {
    const count = pullRequests.filter((pr) => pr.state === state).length;
    return count ? [{ state, count }] : [];
  });
  const label = pullRequests.length === 1 ? `Pull request #${first.number}, ${first.state}`
    : `Pull requests: ${counts.map(({ state, count }) => `${count} ${state}`).join(", ")}`;
  const icon = (state: ChatPullRequest["state"]) => <PullRequestIcon size="h-3 w-3" state={state} className={PULL_REQUEST_STATE_COLORS[state]} />;
  return (
    <span className="clanky-badge-enter inline-flex shrink-0 items-center gap-1" role="img" aria-label={label} title={label}>
      {pullRequests.length === 1 ? <>{icon(first.state)}<small aria-hidden="true">#{first.number}</small></>
        : counts.map(({ state, count }) => <span key={state} className="inline-flex items-center gap-0.5" aria-hidden="true">{icon(state)}<small>{count}</small></span>)}
    </span>
  );
}
