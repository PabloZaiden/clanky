import { memo, useCallback, useMemo } from "react";
import { LazyDetails } from "./lazy-details";
import { ReasoningGroupEntry } from "./reasoning-group-entry";
import { ToolEntry } from "./tool-entry";
import { ActivityIndicator } from "./activity-indicator";
import { HarnessToolActivity } from "../harness-activity";
import type { ToolCallData, ToolCallDisplayData } from "@/shared";
import {
  formatThoughtDuration,
  formatTime,
  getWorkingGroupToolSummary,
  isToolCallInProgress,
} from "./utils";
import type {
  ReasoningGroupEntryBase,
  TranscriptFileLinkContext,
  WorkingGroupEntryBase,
} from "./types";

type FlatWorkingItem =
  | { type: "tool"; key: string; tool: ToolCallDisplayData }
  | { type: "reasoning"; key: string; entry: ReasoningGroupEntryBase };

interface WorkingGroupEntryProps {
  entry: WorkingGroupEntryBase & {
    showTimestamp: boolean;
    showDate: boolean;
    showGroupHeader: boolean;
  };
  localDayKey: number;
  spacingClass: string;
  markdownEnabled: boolean;
  fileLinkContext?: TranscriptFileLinkContext;
  toolPathDisplayRoot?: string;
  onLoadToolDetails?: (toolCallId: string) => Promise<ToolCallData | null>;
}

export const WorkingGroupEntry = memo(function WorkingGroupEntry({
  entry,
  spacingClass,
  markdownEnabled,
  fileLinkContext,
  toolPathDisplayRoot,
  onLoadToolDetails,
}: WorkingGroupEntryProps) {
  const toolSummary = getWorkingGroupToolSummary(entry.entries);
  const summary = entry.isActive
    ? `Thinking and using ${toolSummary}…`
    : `Worked for ${formatThoughtDuration(entry.timestamp, entry.endedAt ?? entry.lastTimestamp)} · thought and used ${toolSummary}`;
  const flatItems = useMemo<FlatWorkingItem[]>(() => {
    const items: FlatWorkingItem[] = [];
    for (const child of entry.entries) {
      if (child.type === "tool-group") {
        for (const tool of child.tools) {
          items.push({ type: "tool", key: `working-tool-${tool.id}`, tool });
        }
      } else if (child.type === "reasoning-group") {
        items.push({ type: "reasoning", key: `working-reasoning-${child.id}`, entry: child });
      }
    }
    return items;
  }, [entry.entries]);
  const allToolIds = useMemo(
    () => flatItems.flatMap((item) => item.type === "tool" ? [item.tool.id] : []),
    [flatItems],
  );
  const renderContent = useCallback(
    () => (
      <div className="clanky-work-list clanky-work-list-scroll" data-working-group-panel="true">
        {flatItems.map((item) => {
          if (item.type === "tool") {
            return (
              <ToolEntry
                key={item.key}
                data={item.tool}
                timestamp={item.tool.timestamp}
                showTimestamp={false}
                showDate={false}
                spacingClass=""
                isActive={isToolCallInProgress(item.tool)}
                toolPathDisplayRoot={toolPathDisplayRoot}
                onLoadToolDetails={onLoadToolDetails}
              />
            );
          }

          return (
            <ReasoningGroupEntry
              key={item.key}
              entry={{
                ...item.entry,
                showTimestamp: false,
                showDate: false,
                showGroupHeader: false,
              }}
              spacingClass=""
              showActivityIndicator={false}
              compact
              markdownEnabled={markdownEnabled}
              fileLinkContext={fileLinkContext}
            />
          );
        })}
      </div>
    ),
    [
      fileLinkContext,
      flatItems,
      markdownEnabled,
      onLoadToolDetails,
      toolPathDisplayRoot,
    ],
  );

  return (
    <div
      className={`group ${spacingClass}`.trim()}
      data-entry-type="working-group"
      data-working-active={entry.isActive ? "true" : "false"}
    >
      {entry.showTimestamp && (
        <time className="mb-1 block text-[11px] text-[var(--wapp-muted)]" dateTime={entry.timestamp}>
          {formatTime(entry.timestamp, entry.showDate)}
        </time>
      )}
      <LazyDetails
        summary={
          <ActivityIndicator
            active={entry.isActive}
            label="Working"
            transitionValue={entry.isActive ? "" : undefined}
            data-working-summary="true"
          >
            {summary}
          </ActivityIndicator>
        }
        defaultOpen={false}
        renderContent={renderContent}
        className="w-full"
        triggerClassName="clanky-work-disclosure"
        panelClassName="mt-1"
      />
      <HarnessToolActivity toolIds={allToolIds} />
    </div>
  );
});
