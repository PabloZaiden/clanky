import { memo, useCallback, useMemo } from "react";
import type { ToolGroupEntryBase } from "./types";
import type { ToolCallData } from "@/shared";
import type { ToolCallKind } from "@/shared/tool-call-presentation";
import {
  formatTime,
  isToolCallInProgress,
} from "./utils";
import { ActivityIndicator } from "./activity-indicator";
import { LazyDetails } from "./lazy-details";
import { ToolEntry } from "./tool-entry";
import { getToolMeta } from "./tool-inference";
import { useToolHarnessActivityMap } from "../harness-activity";
import type { HarnessActivity } from "@/shared/harness-control";

interface ToolGroupEntryProps {
  entry: ToolGroupEntryBase & {
    showTimestamp: boolean;
    showDate: boolean;
  };
  spacingClass: string;
  toolPathDisplayRoot?: string;
  onLoadToolDetails?: (toolCallId: string) => Promise<ToolCallData | null>;
}

interface ToolCategoryLabels {
  singular: string;
  plural: string;
}

function getToolCategoryLabels(kind: ToolCallKind): ToolCategoryLabels {
  switch (kind) {
    case "view":
      return { singular: "read", plural: "reads" };
    case "view_image":
      return { singular: "image view", plural: "image views" };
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
    case "background_task":
      return { singular: "background task", plural: "background tasks" };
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
    case "subagent":
      return { singular: "subagent", plural: "subagents" };
    case "ask_user":
      return { singular: "question", plural: "questions" };
    case "clanky_chat":
      return { singular: "chat action", plural: "chat actions" };
    case "clanky_workspace":
      return { singular: "workspace action", plural: "workspace actions" };
    case "clanky_server":
      return { singular: "host check", plural: "host checks" };
    case "clanky_notification":
      return { singular: "notification", plural: "notifications" };
    case "clanky_html":
      return { singular: "visual", plural: "visuals" };
    case "clanky_operation":
      return { singular: "Clanky operation", plural: "Clanky operations" };
    case "clanky_result":
      return { singular: "result read", plural: "result reads" };
    case "clanky_ui":
      return { singular: "UI action", plural: "UI actions" };
    case "clanky_secret":
      return { singular: "secret", plural: "secrets" };
    case "automation_result":
      return { singular: "automation result", plural: "automation results" };
    case "unknown":
      return { singular: "tool", plural: "tools" };
  }
}

export function getToolGroupHeader(
  entry: ToolGroupEntryBase,
  toolPathDisplayRoot?: string,
  activitiesByToolId?: ReadonlyMap<string, HarnessActivity>,
): { primary: string; detail?: string } {
  const counts = new Map<string, { labels: ToolCategoryLabels; count: number }>();

  for (const tool of entry.tools) {
    const meta = getToolMeta(tool, {
      pathDisplayRoot: toolPathDisplayRoot,
      activityKind: activitiesByToolId?.get(tool.id)?.kind,
    });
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
  const activitiesByToolId = useToolHarnessActivityMap();
  const header = useMemo(
    () => getToolGroupHeader(entry, toolPathDisplayRoot, activitiesByToolId),
    [activitiesByToolId, entry, toolPathDisplayRoot]
  );
  const renderContent = useCallback(
    () => (
      <div className="clanky-work-list clanky-work-list-scroll" data-tool-group-panel="true">
        {entry.tools.map((tool) => (
          <ToolEntry
            key={`tool-${tool.id}`}
            data={tool}
            isActive={isToolCallInProgress(tool)}
            toolPathDisplayRoot={toolPathDisplayRoot}
            onLoadToolDetails={onLoadToolDetails}
          />
        ))}
      </div>
    ),
    [entry.tools, onLoadToolDetails, toolPathDisplayRoot],
  );

  return (
    <div
      className={`group ${spacingClass}`.trim()}
      data-entry-type="tool-group"
      data-tool-group-active={entry.isActive ? "true" : "false"}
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
            className="min-w-0"
            data-tool-group-summary="true"
          >
            <span className="inline-flex min-w-0 max-w-full items-center gap-1">
              <span className="shrink-0">{header.primary}</span>
              {header.detail && <span className="min-w-0 truncate">· {header.detail}</span>}
            </span>
          </ActivityIndicator>
        }
        renderContent={renderContent}
        className="w-full"
        triggerClassName="clanky-work-disclosure"
        panelClassName="mt-1"
      />
    </div>
  );
});
