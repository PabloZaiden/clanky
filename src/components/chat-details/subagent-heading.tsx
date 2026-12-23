import type { ReactNode } from "react";
import type { Workspace } from "@/shared";
import { formatStatusLabel, StateText, WorkspaceIconMark } from "../common";

export function SubagentHeading({ title, workspace, location, status, model, onBack, actions, children }: {
  title: string;
  workspace?: Workspace;
  location?: string;
  status: string;
  model: string;
  onBack: () => void;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="dark-scrollbar max-h-[45%] shrink-0 overflow-y-auto">
      <div className="flex items-center gap-1.5 text-[13px] text-[var(--wapp-muted)]">
        <button
          type="button"
          autoFocus
          aria-label="Back to activity"
          className="flex size-11 shrink-0 items-center justify-center rounded-lg text-[var(--wapp-primary)] hover:bg-[var(--wapp-surface-pill)]"
          onClick={onBack}
        >
          <svg aria-hidden="true" className="size-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
            <path d="m15 5-7 7 7 7" />
          </svg>
        </button>
        {workspace && <WorkspaceIconMark workspace={workspace} />}
        <span className="truncate">{[workspace?.name ?? location, model].filter(Boolean).join(" · ")}</span>
        <StateText className="mr-auto shrink-0">{formatStatusLabel(status)}</StateText>
        {actions}
      </div>
      <h3 className="mb-2.5 mt-1 px-1 text-[17px] font-semibold [overflow-wrap:anywhere]">{title}</h3>
      {children}
    </div>
  );
}
