import { memo, useId, useMemo, useState } from "react";
import type { ToolGroupEntryBase } from "./types";
import type { ToolCallData } from "@/shared";
import {
  formatTime,
  isToolCallInProgress,
} from "./utils";
import { ToolEntry } from "./tool-entry";
import { getToolMeta, type InferredToolKind } from "./tool-inference";
import { HarnessToolActivity } from "../harness-activity";

interface ToolGroupEntryProps {
  entry: ToolGroupEntryBase & {
    showTimestamp: boolean;
    showDate: boolean;
    showGroupHeader: boolean;
  };
  localDayKey: number;
  spacingClass: string;
  toolPathDisplayRoot?: string;
  onLoadToolDetails?: (toolCallId: string) => Promise<ToolCallData | null>;
}

const INLINE_TOOL_GROUP_THRESHOLD = 3;

interface ToolCategoryLabels {
  singular: string;
  plural: string;
}

function getToolCategoryLabels(kind: InferredToolKind): ToolCategoryLabels {
  switch (kind) {
    case "view":
      return { singular: "read", plural: "reads" };
    case "edit":
      return { singular: "edit", plural: "edits" };
    case "bash":
      return { singular: "command", plural: "commands" };
    case "rg":
    case "glob":
    case "web_search":
      return { singular: "search", plural: "searches" };
    case "apply_patch":
      return { singular: "patch", plural: "patches" };
    case "read_bash":
      return { singular: "shell read", plural: "shell reads" };
    case "write_bash":
      return { singular: "shell write", plural: "shell writes" };
    case "sql":
      return { singular: "query", plural: "queries" };
    case "github_mcp":
      return { singular: "GitHub call", plural: "GitHub calls" };
    case "web_fetch":
      return { singular: "fetch", plural: "fetches" };
    case "todo":
      return { singular: "todo update", plural: "todo updates" };
    case "skill":
      return { singular: "skill", plural: "skills" };
    case "rubber_duck":
      return { singular: "agent call", plural: "agent calls" };
    case "unknown":
      return { singular: "tool", plural: "tools" };
  }
}

export function getToolGroupHeader(
  entry: ToolGroupEntryBase,
  toolPathDisplayRoot?: string,
): { primary: string; detail?: string } {
  const counts = new Map<string, { labels: ToolCategoryLabels; count: number }>();

  for (const tool of entry.tools) {
    const meta = getToolMeta(tool, { pathDisplayRoot: toolPathDisplayRoot });
    const labels = getToolCategoryLabels(meta.kind);
    const existing = counts.get(labels.plural);
    if (existing) {
      existing.count += 1;
    } else {
      counts.set(labels.plural, { labels, count: 1 });
    }
  }

  const ordered = [...counts.values()].sort((left, right) => right.count - left.count);
  if (ordered.length === 1 && ordered[0]) {
    const only = ordered[0];
    return {
      primary: `${only.count} ${only.count === 1 ? only.labels.singular : only.labels.plural}`,
    };
  }

  const toolCount = entry.tools.length;
  const parts = ordered
    .slice(0, 3)
    .map(({ labels, count }) => `${count} ${count === 1 ? labels.singular : labels.plural}`);
  const detail = ordered.length > 3 ? `${parts.join(", ")}…` : parts.join(", ");

  return {
    primary: `${toolCount} tool call${toolCount === 1 ? "" : "s"}`,
    ...(detail.length > 0 ? { detail } : {}),
  };
}

export const ToolGroupEntry = memo(function ToolGroupEntry({
  entry,
  spacingClass,
  toolPathDisplayRoot,
  onLoadToolDetails,
}: ToolGroupEntryProps) {
  const [isExpanded, setIsExpanded] = useState(false);
  const panelId = useId();
  const labelId = useId();
  const header = useMemo(
    () => getToolGroupHeader(entry, toolPathDisplayRoot),
    [entry, toolPathDisplayRoot]
  );

  if (entry.tools.length < INLINE_TOOL_GROUP_THRESHOLD) {
    return (
      <div
        className={`group ${spacingClass}`.trim()}
        data-entry-type="tool-group"
        data-tool-group-inline="true"
      >
        <div className="min-w-0">
          <HarnessToolActivity toolIds={entry.tools.map((tool) => tool.id)} />
          {entry.showTimestamp && (
            <time className="mb-0.5 block text-[11px] text-[var(--wapp-muted)]" dateTime={entry.timestamp}>
              {formatTime(entry.timestamp, entry.showDate)}
            </time>
          )}
          <div className="clanky-work-list">
            {entry.tools.map((tool) => (
              <ToolEntry
                key={`tool-${tool.id}`}
                data={tool}
                timestamp={tool.timestamp}
                showTimestamp={false}
                showDate={false}
                spacingClass=""
                isActive={isToolCallInProgress(tool)}
                toolPathDisplayRoot={toolPathDisplayRoot}
                onLoadToolDetails={onLoadToolDetails}
              />
            ))}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={`group ${spacingClass}`.trim()} data-entry-type="tool-group">
      <div className="min-w-0">
        <HarnessToolActivity toolIds={entry.tools.map((tool) => tool.id)} />
        <div className="flex min-w-0 items-center justify-between gap-2">
          <button
            type="button"
            className="clanky-work-disclosure"
            aria-expanded={isExpanded}
            aria-controls={panelId}
            id={labelId}
            onClick={() => setIsExpanded((current) => !current)}
            data-tool-group-toggle="true"
          >
            <span className="shrink-0">{header.primary}</span>
            {header.detail && <span className="min-w-0 truncate">· {header.detail}</span>}
          </button>
          {entry.showTimestamp && (
            <time className="shrink-0 text-[13px] text-[var(--wapp-muted)]" dateTime={entry.timestamp}>
              {formatTime(entry.timestamp, entry.showDate)}
            </time>
          )}
        </div>
        <div
          hidden={!isExpanded}
          id={panelId}
          role="region"
          aria-labelledby={labelId}
          className="clanky-work-list clanky-work-list-scroll mt-1"
          data-tool-group-panel="true"
        >
          {entry.tools.map((tool) => (
            <ToolEntry
              key={`tool-${tool.id}`}
              data={tool}
              timestamp={tool.timestamp}
              showTimestamp={false}
              showDate={false}
              spacingClass=""
              isActive={isToolCallInProgress(tool)}
              toolPathDisplayRoot={toolPathDisplayRoot}
              onLoadToolDetails={onLoadToolDetails}
            />
          ))}
        </div>
      </div>
    </div>
  );
});
