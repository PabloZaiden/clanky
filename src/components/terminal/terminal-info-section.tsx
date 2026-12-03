import { useState } from "react";
import { DateTimeValue } from "@pablozaiden/webapp/web";
import type { TerminalSession } from "@/shared";
import { StatusBadge } from "../common";
import { CompactBar } from "./compact-bar";

export interface TerminalInfoSectionProps {
  session: TerminalSession;
}

export function TerminalInfoSection({ session }: TerminalInfoSectionProps) {
  const [expanded, setExpanded] = useState(false);

  const summary = session.state.error ? (
    <div className="flex justify-end">
      <StatusBadge variant="error" className="shrink-0">
        error
      </StatusBadge>
    </div>
  ) : null;

  return (
    <CompactBar
      title="Terminal Info"
      expanded={expanded}
      onToggle={() => setExpanded((current) => !current)}
      summary={summary}
    >
      <dl className="grid gap-3 text-sm sm:grid-cols-2">
        <div className="min-w-0">
          <dt className="text-gray-500 dark:text-gray-400">Directory</dt>
          <dd className="break-words font-mono text-gray-900 dark:text-gray-100 [overflow-wrap:anywhere]">
            {session.config.directory}
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-gray-500 dark:text-gray-400">Last connected</dt>
          <dd className="text-gray-900 dark:text-gray-100">{session.state.lastConnectedAt ? <DateTimeValue value={session.state.lastConnectedAt} /> : "Never"}</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-gray-500 dark:text-gray-400">Transport</dt>
          <dd className="text-gray-900 dark:text-gray-100">
            {session.config.executionHostBinding.host.kind}
          </dd>
        </div>
        {session.state.error && (
          <div className="min-w-0 sm:col-span-2">
            <dt className="text-gray-500 dark:text-gray-400">Last error</dt>
            <dd className="break-words text-red-600 dark:text-red-400">{session.state.error}</dd>
          </div>
        )}
      </dl>
    </CompactBar>
  );
}
