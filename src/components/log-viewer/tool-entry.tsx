import { memo, useCallback, useEffect, useMemo, useState } from "react";
import type { ToolCallData, ToolCallDisplayData } from "@/shared";
import { isToolCallDetailsStale, isToolCallSummary } from "@/shared/tool-call";
import { getDiffFileStatusPresentation } from "../common/diff-file-status";
import { DiffPatchViewer } from "../common/diff-patch-viewer";
import { HighlightedJsonBlock } from "./highlighted-json-block";
import { LazyDetails } from "./lazy-details";
import { formatTime } from "./utils";
import { ActivityIndicator } from "./activity-indicator";
import { HarnessToolActivity } from "../harness-activity";
import { ToolKindIcon } from "./tool-kind-icon";
import {
  formatToolValue,
  getStructuredToolDetails,
  getTextFromOutput,
  getToolMeta,
  type ToolDetailBlock,
} from "./tool-inference";

interface ToolEntryProps {
  data: ToolCallDisplayData;
  timestamp: string;
  showTimestamp: boolean;
  showDate: boolean;
  spacingClass: string;
  isActive?: boolean;
  toolPathDisplayRoot?: string;
  onLoadToolDetails?: (toolCallId: string) => Promise<ToolCallData | null>;
}

const toolPanelClassName = "space-y-3 text-gray-900 dark:text-gray-100";

/** Renders text-like output content, highlighting it when it is valid JSON. */
function RenderedContent({ output }: { output: unknown }) {
  const content = getTextFromOutput(output) ?? formatToolValue(output);
  return <HighlightedJsonBlock value={content} />;
}

function hasMeaningfulToolValue(value: unknown): boolean {
  if (value == null) {
    return false;
  }
  if (typeof value === "string") {
    return value.length > 0;
  }
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  if (typeof value === "object") {
    return Object.keys(value).length > 0;
  }
  return true;
}

function ApplyPatchBlockView({ block }: { block: Extract<ToolDetailBlock, { type: "patch" }> }) {
  return (
    <div className="space-y-2" data-tool-block="patch">
      {block.title && (
        <div className="text-[11px] uppercase tracking-[0.22em] text-gray-500">{block.title}</div>
      )}
      <div className="space-y-2">
        {block.files.map((file, index) => {
          const statusPresentation = getDiffFileStatusPresentation(file.status);

          return (
            <div
              key={`${file.oldPath ?? file.path}-${file.path}-${index}`}
              className="overflow-hidden rounded bg-gray-50 text-base dark:bg-neutral-900 [&_pre]:text-base"
              data-tool-patch-file="true"
              data-tool-patch-status={file.status}
            >
              <div className="flex items-center gap-2 p-2 text-left sm:gap-3">
                <span className={`font-medium ${statusPresentation.className}`}>{statusPresentation.symbol}</span>
                <span className="min-w-0 flex-1 truncate font-mono text-gray-900 dark:text-gray-100">
                  {file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
                </span>
                <span className="whitespace-nowrap text-gray-500 dark:text-gray-400">
                  <span className="text-green-600 dark:text-green-400">+{file.additions}</span>
                  {" "}
                  <span className="text-red-600 dark:text-red-400">-{file.deletions}</span>
                </span>
              </div>
              {file.patch ? (
                <DiffPatchViewer patch={file.patch} />
              ) : (
                <div className="rounded-b bg-gray-100 px-3 py-2 font-mono text-base text-gray-600 dark:bg-neutral-950 dark:text-gray-400">
                  {file.status === "deleted" ? "File deleted by patch." : "No diff hunks in patch."}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function ToolDetailBlockView({ block }: { block: ToolDetailBlock }) {
  if (block.type === "rows") {
    return (
      <div className="space-y-2" data-tool-block="rows">
        {block.title && (
          <div className="text-[11px] uppercase tracking-[0.22em] text-gray-500">{block.title}</div>
        )}
        <dl className="space-y-2">
          {block.rows.map((row, index) => (
            <div key={`${row.label}-${row.value}-${index}`} className="grid gap-1 sm:grid-cols-[9rem,minmax(0,1fr)] sm:gap-3">
              <dt className="text-[11px] uppercase tracking-[0.18em] text-gray-500">{row.label}</dt>
              <dd className="min-w-0 break-words text-base leading-6 text-gray-900 dark:text-gray-100">{row.value}</dd>
            </div>
          ))}
        </dl>
      </div>
    );
  }

  if (block.type === "list") {
    return (
      <div className="space-y-2" data-tool-block="list">
        {block.title && (
          <div className="text-[11px] uppercase tracking-[0.22em] text-gray-500">{block.title}</div>
        )}
        <ul className="space-y-1 rounded-md border border-gray-200 bg-gray-50/80 p-3 text-base leading-6 text-gray-900 dark:border-white/10 dark:bg-white/[0.03] dark:text-gray-100">
          {block.items.map((item, index) => (
            <li key={`${item}-${index}`} className="break-words">{item}</li>
          ))}
        </ul>
      </div>
    );
  }

  if (block.type === "json") {
    return (
      <div className="space-y-2" data-tool-block="json">
        {block.title && (
          <div className="text-[11px] uppercase tracking-[0.22em] text-gray-500">{block.title}</div>
        )}
        <HighlightedJsonBlock value={block.value} />
      </div>
    );
  }

  if (block.type === "text") {
    return (
      <div className="space-y-2" data-tool-block="text">
        {block.title && (
          <div className="text-[11px] uppercase tracking-[0.22em] text-gray-500">{block.title}</div>
        )}
        <RenderedContent output={block.content} />
      </div>
    );
  }

  if (block.type === "patch") {
    return <ApplyPatchBlockView block={block} />;
  }

  return (
    <div className="space-y-2" data-tool-block="code">
      {block.title && (
        <div className="text-[11px] uppercase tracking-[0.22em] text-gray-500">{block.title}</div>
      )}
      <HighlightedJsonBlock value={block.content} />
    </div>
  );
}

function ToolDetailSection({ blocks }: { blocks: ToolDetailBlock[] }) {
  return (
    <div className="space-y-3">
      {blocks.map((block, index) => (
        <ToolDetailBlockView key={`${block.type}-${block.title ?? "untitled"}-${index}`} block={block} />
      ))}
    </div>
  );
}

export const ToolEntry = memo(function ToolEntry({
  data: tool,
  timestamp,
  showTimestamp,
  showDate,
  spacingClass,
  isActive = false,
  toolPathDisplayRoot,
  onLoadToolDetails,
}: ToolEntryProps) {
  const isSummary = isToolCallSummary(tool);
  const [details, setDetails] = useState<ToolCallData | null>(() => isSummary ? null : tool);
  const [detailsLoading, setDetailsLoading] = useState(false);
  const [detailsError, setDetailsError] = useState<string | null>(null);
  const activeTool = details ?? (isSummary ? null : tool);
  useEffect(() => {
    if (!isSummary) {
      setDetails(tool);
      return;
    }
    if (details && isToolCallDetailsStale(tool, details)) {
      setDetails(null);
    }
  }, [details, isSummary, tool]);
  const meta = getToolMeta(activeTool ?? tool, { pathDisplayRoot: toolPathDisplayRoot });
  const structuredDetails = useMemo(
    () => activeTool
      ? getStructuredToolDetails(activeTool, { pathDisplayRoot: toolPathDisplayRoot })
      : null,
    [activeTool, toolPathDisplayRoot]
  );
  const normalizedOutputBlocks = useMemo(() => {
    if (!structuredDetails || structuredDetails.outputBlocks.length !== 1) {
      return structuredDetails?.outputBlocks ?? [];
    }

    const [block] = structuredDetails.outputBlocks;
    if (!block?.title || block.title.toLowerCase() !== meta.outputLabel.toLowerCase()) {
      return structuredDetails.outputBlocks;
    }

    return [{ ...block, title: undefined } satisfies ToolDetailBlock];
  }, [structuredDetails, meta.outputLabel]);
  const isFailed = tool.status === "failed";
  const iconClassName = isFailed
    ? "text-red-600 dark:text-red-400"
    : "text-[var(--wapp-muted)] opacity-80";
  const summaryTextClassName = isFailed
    ? "min-w-0 truncate text-red-600 dark:text-red-400"
    : "min-w-0 truncate";

  const inputSummary = (
    <ActivityIndicator
      active={isActive}
      label="Working"
      transitionValue={meta.summary}
      className="min-w-0 flex-1 gap-2"
      data-tool-summary="true"
    >
      <ToolKindIcon kind={meta.kind} failed={isFailed} className={iconClassName} />
      {isFailed && <span className="sr-only">Failed: </span>}
      <span className={summaryTextClassName} title={meta.summary}>{meta.summary}</span>
    </ActivityIndicator>
  );
  const hasMeaningfulInput = activeTool ? hasMeaningfulToolValue(activeTool.input) : false;
  const hasOutput = activeTool ? hasMeaningfulToolValue(activeTool.output) : false;
  const canExpand = isSummary
    ? tool.hasInput || tool.hasOutput
    : hasMeaningfulInput || hasOutput;

  const inputContent = activeTool
    ? structuredDetails && structuredDetails.inputBlocks.length > 0
      ? <ToolDetailSection blocks={structuredDetails.inputBlocks} />
      : <HighlightedJsonBlock value={activeTool.input} />
    : null;

  const outputContent = activeTool
    ? normalizedOutputBlocks.length > 0
      ? <ToolDetailSection blocks={normalizedOutputBlocks} />
      : meta.outputType === "text"
        ? <RenderedContent output={activeTool.output} />
        : <HighlightedJsonBlock value={activeTool.output} />
    : null;

  const loadDetails = useCallback(async () => {
    const detailsAreStale = isSummary && details !== null && isToolCallDetailsStale(tool, details);
    if (!isSummary || (details !== null && !detailsAreStale) || detailsLoading) {
      return;
    }
    if (!onLoadToolDetails) {
      setDetailsError("Tool call details are unavailable");
      return;
    }

    if (detailsAreStale) {
      setDetails(null);
    }
    setDetailsLoading(true);
    setDetailsError(null);
    try {
      const loaded = await onLoadToolDetails(tool.id);
      if (!loaded) {
        throw new Error("Tool call details were not found");
      }
      setDetails(loaded);
    } catch (error) {
      setDetailsError(String(error));
    } finally {
      setDetailsLoading(false);
    }
  }, [details, detailsLoading, isSummary, onLoadToolDetails, tool.id]);

  const renderDetailsContent = useCallback(
    () => {
      if (!activeTool) {
        return (
          <div className="text-sm text-gray-500 dark:text-gray-400">
            {detailsLoading ? "Loading tool details…" : detailsError ?? "Tool details are unavailable"}
          </div>
        );
      }

      return (
        <div className={toolPanelClassName} data-tool-panel-tone="neutral">
          {hasMeaningfulInput && (
            <div>
              <div className="mb-2 text-[11px] uppercase tracking-[0.18em] text-gray-500 dark:text-gray-400">Input</div>
              {inputContent}
            </div>
          )}
          {hasOutput && (
            <div>
              <div className="mb-2 text-[11px] uppercase tracking-[0.18em] text-gray-500 dark:text-gray-400">{meta.outputLabel}</div>
              {outputContent}
            </div>
          )}
          {!hasMeaningfulInput && !hasOutput && (
            <div className="text-sm text-gray-500 dark:text-gray-400">No additional details.</div>
          )}
        </div>
      );
    },
    [
      activeTool,
      detailsError,
      detailsLoading,
      hasMeaningfulInput,
      hasOutput,
      inputContent,
      meta.outputLabel,
      outputContent,
    ],
  );

  return (
    <div
      className={`group ${spacingClass}`.trim()}
      data-entry-type="tool"
      data-tool-kind={meta.kind}
      data-tool-status={tool.status}
    >
      <HarnessToolActivity toolIds={[tool.id]} />
      {showTimestamp && (
        <time className="mb-0.5 block text-[11px] text-[var(--wapp-muted)]" dateTime={timestamp}>
          {formatTime(timestamp, showDate)}
        </time>
      )}
      <div className="min-w-0 w-full">
        {canExpand ? (
          <LazyDetails
            summary={inputSummary}
            renderContent={renderDetailsContent}
            onOpen={() => void loadDetails()}
            contentRevision={tool.detailRevision}
            className="w-full"
            triggerClassName="clanky-work-row"
            panelClassName="mt-1.5 pl-6 pb-1"
          />
        ) : (
          <div className="clanky-work-row" data-interactive="false">
            {inputSummary}
          </div>
        )}
      </div>
    </div>
  );
});
