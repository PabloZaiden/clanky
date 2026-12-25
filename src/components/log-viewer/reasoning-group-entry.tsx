import { memo, useCallback } from "react";
import { LazyDetails } from "./lazy-details";
import { LogEntryItem } from "./log-entry-item";
import { formatThoughtDuration, formatTime } from "./utils";
import type { ReasoningGroupEntryBase, TranscriptFileLinkContext } from "./types";
import { ActivityIndicator } from "./activity-indicator";
import { ToolKindIcon } from "./tool-kind-icon";

interface ReasoningGroupEntryProps {
  entry: ReasoningGroupEntryBase & {
    showTimestamp: boolean;
    showDate: boolean;
    showGroupHeader: boolean;
  };
  spacingClass: string;
  showActivityIndicator?: boolean;
  compact?: boolean;
  markdownEnabled: boolean;
  fileLinkContext?: TranscriptFileLinkContext;
}

export const ReasoningGroupEntry = memo(function ReasoningGroupEntry({
  entry,
  spacingClass,
  showActivityIndicator = true,
  compact = false,
  markdownEnabled,
  fileLinkContext,
}: ReasoningGroupEntryProps) {
  const summary = entry.isActive
    ? "Thinking…"
    : `Thought for ${formatThoughtDuration(entry.timestamp, entry.endedAt ?? entry.lastTimestamp)}`;
  const renderContent = useCallback(
    () => (
      <div className="space-y-2" data-reasoning-panel="true">
        {entry.logs.map((log, index) => (
          <LogEntryItem
            key={`reasoning-${log.id}`}
            data={log}
            showTimestamp={false}
            showDate={false}
            showGroupHeader={false}
            spacingClass={index === 0 ? "" : "mt-2"}
            markdownEnabled={markdownEnabled}
            fileLinkContext={fileLinkContext}
          />
        ))}
      </div>
    ),
    [entry.logs, fileLinkContext, markdownEnabled],
  );

  return (
    <div
      className={`group ${spacingClass}`.trim()}
      data-entry-type="reasoning-group"
      data-reasoning-active={entry.isActive ? "true" : "false"}
    >
      {entry.showTimestamp && (
        <time className="mb-1 block text-[11px] text-gray-500" dateTime={entry.timestamp}>
          {formatTime(entry.timestamp, entry.showDate)}
        </time>
      )}
      <LazyDetails
        summary={
          <ActivityIndicator
            active={entry.isActive && showActivityIndicator}
            label="Thinking"
            className={compact ? "min-w-0 flex-1 gap-2" : undefined}
            data-reasoning-summary="true"
          >
            {compact && <ToolKindIcon kind="reasoning" className="text-[var(--wapp-muted)] opacity-80" />}
            <span className="min-w-0 truncate">{summary}</span>
          </ActivityIndicator>
        }
        defaultOpen={false}
        renderContent={renderContent}
        className="w-full"
        triggerClassName={compact ? "clanky-work-row" : "clanky-work-disclosure"}
        panelClassName={compact ? "mt-1.5 pl-6 pb-1" : "mt-2"}
      />
    </div>
  );
});
