import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "@pablozaiden/webapp/web";
import type { MessageAttachment, ToolCallData, ToolCallDisplayData } from "@/shared";
import { hasToolCallImagePreview, isToolCallDetailsStale, isToolCallSummary } from "@/shared/tool-call";
import { getDiffFileStatusPresentation } from "../common/diff-file-status";
import { DiffPatchViewer } from "../common/diff-patch-viewer";
import { ImageViewerModal } from "../ImageViewerModal";
import { HighlightedJsonBlock } from "./highlighted-json-block";
import { LazyDetails } from "./lazy-details";
import { ActivityIndicator } from "./activity-indicator";
import { useToolHarnessActivity } from "../harness-activity";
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
  isActive?: boolean;
  toolPathDisplayRoot?: string;
  onLoadToolDetails?: (toolCallId: string, signal?: AbortSignal) => Promise<ToolCallData | null>;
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

function hasMeaningfulRedactedOutput(value: unknown, depth = 0): boolean {
  if (value == null || depth > 8) {
    return false;
  }
  if (typeof value === "string") {
    return value.trim().length > 0;
  }
  if (Array.isArray(value)) {
    return value.some((entry) => hasMeaningfulRedactedOutput(entry, depth + 1));
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (record["type"] === "text" && typeof record["text"] === "string") {
      return Object.entries(record).some(([key, entry]) =>
        key !== "type" && hasMeaningfulRedactedOutput(entry, depth + 1));
    }
    return Object.values(record).some((entry) => hasMeaningfulRedactedOutput(entry, depth + 1));
  }
  return true;
}

function ToolDetailBlockBody({ block }: { block: ToolDetailBlock }) {
  if (block.type === "patch") {
    return (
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
    );
  }

  if (block.type === "rows") {
    return (
      <dl className="space-y-2">
        {block.rows.map((row, index) => (
          <div key={`${row.label}-${row.value}-${index}`} className="grid gap-1 sm:grid-cols-[9rem,minmax(0,1fr)] sm:gap-3">
            <dt className="text-[11px] uppercase tracking-[0.18em] text-gray-500">{row.label}</dt>
            <dd className="min-w-0 break-words text-base leading-6 text-gray-900 dark:text-gray-100">{row.value}</dd>
          </div>
        ))}
      </dl>
    );
  }

  if (block.type === "list") {
    return (
      <ul className="space-y-1 rounded-md border border-gray-200 bg-gray-50/80 p-3 text-base leading-6 text-gray-900 dark:border-white/10 dark:bg-white/[0.03] dark:text-gray-100">
        {block.items.map((item, index) => (
          <li key={`${item}-${index}`} className="break-words">{item}</li>
        ))}
      </ul>
    );
  }

  if (block.type === "json") {
    return <HighlightedJsonBlock value={block.value} />;
  }

  return <HighlightedJsonBlock value={block.content} />;
}

function ToolDetailBlockView({ block }: { block: ToolDetailBlock }) {
  return (
    <div className="space-y-2" data-tool-block={block.type}>
      {block.title && (
        <div className="text-[11px] uppercase tracking-[0.22em] text-gray-500">{block.title}</div>
      )}
      <ToolDetailBlockBody block={block} />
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
  isActive = false,
  toolPathDisplayRoot,
  onLoadToolDetails,
}: ToolEntryProps) {
  const isSummary = isToolCallSummary(tool);
  const [details, setDetails] = useState<ToolCallData | null>(() => isSummary ? null : tool);
  const [detailsLoading, setDetailsLoading] = useState(false);
  const [detailsError, setDetailsError] = useState<string | null>(null);
  const [selectedImage, setSelectedImage] = useState<MessageAttachment | null>(null);
  const [failedImageIds, setFailedImageIds] = useState<ReadonlySet<string>>(() => new Set());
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
  useEffect(() => {
    setFailedImageIds(new Set());
  }, [activeTool]);
  const harnessActivity = useToolHarnessActivity(tool.id);
  const metaContext = useMemo(
    () => ({
      pathDisplayRoot: toolPathDisplayRoot,
      activityKind: harnessActivity?.kind,
      activityModel: harnessActivity?.effectiveModel ?? harnessActivity?.requestedModel,
    }),
    [harnessActivity?.effectiveModel, harnessActivity?.kind, harnessActivity?.requestedModel, toolPathDisplayRoot],
  );
  const meta = getToolMeta(activeTool ?? tool, metaContext);
  const imagePreviews = useMemo(
    () => activeTool && hasToolCallImagePreview(activeTool)
      ? (activeTool.extras?.filter(
          (extra) => extra.type === "image_preview" && extra.image.data.length > 0,
        ) ?? [])
      : [],
    [activeTool],
  );
  const structuredDetails = useMemo(
    () => activeTool
      ? getStructuredToolDetails(activeTool, metaContext)
      : null,
    [activeTool, metaContext]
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
  const hasStructuredInput = Boolean(structuredDetails && structuredDetails.inputBlocks.length > 0);
  const hasFallbackExecutionType = !hasStructuredInput && Boolean(meta.executionTypeLabel);
  const hasImagePreviews = imagePreviews.length > 0;
  const hasTextOrStructuredOutput = activeTool
    ? normalizedOutputBlocks.length > 0
      || (hasImagePreviews
        ? hasMeaningfulRedactedOutput(activeTool.output)
        : hasMeaningfulToolValue(activeTool.output))
    : false;
  const hasOutput = hasTextOrStructuredOutput || hasImagePreviews;
  const canExpand = isSummary
    ? tool.hasInput || tool.hasOutput || hasToolCallImagePreview(tool)
    : hasMeaningfulInput || hasStructuredInput || hasOutput;
  const contentRevision = isSummary
    ? `${tool.detailRevision ?? ""}|${tool.status}|${tool.hasInput ? "1" : "0"}|${tool.hasOutput ? "1" : "0"}|${tool.hasImagePreview ? "1" : "0"}`
    : tool.detailRevision;

  const inputContent = activeTool
    ? hasStructuredInput
      ? <ToolDetailSection blocks={structuredDetails!.inputBlocks} />
      : hasFallbackExecutionType
        ? (
            <div className="space-y-3">
              <ToolDetailBlockView block={{ type: "rows", rows: [{ label: "Type", value: meta.executionTypeLabel! }] }} />
              {hasMeaningfulInput && <HighlightedJsonBlock value={activeTool.input} />}
            </div>
          )
        : <HighlightedJsonBlock value={activeTool.input} />
    : null;

  const textOutputContent = activeTool && hasTextOrStructuredOutput
    ? normalizedOutputBlocks.length > 0
      ? <ToolDetailSection blocks={normalizedOutputBlocks} />
      : meta.outputType === "text"
        ? <RenderedContent output={activeTool.output} />
        : <HighlightedJsonBlock value={activeTool.output} />
    : null;

  const outputContent = (
    <div className="space-y-3">
      {hasImagePreviews && (
        <div className="space-y-3" data-tool-image-previews="true">
          {imagePreviews.map((extra) => (
            <figure key={extra.id} className="w-fit max-w-full space-y-1.5">
              {failedImageIds.has(extra.id) ? (
                <div className="rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-sm text-gray-600 dark:border-white/10 dark:bg-white/[0.03] dark:text-gray-300">
                  Could not display {extra.image.filename}.
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setSelectedImage(extra.image)}
                  className="block max-w-full cursor-pointer rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gray-400 dark:focus-visible:ring-gray-500"
                  aria-label={`View ${extra.image.filename}`}
                >
                  <img
                    src={`data:${extra.image.mimeType};base64,${extra.image.data}`}
                    alt={extra.image.filename}
                    className="max-h-80 w-auto max-w-full rounded-lg border border-gray-200/80 object-contain dark:border-white/10"
                    onError={() => {
                      setFailedImageIds((current) => {
                        const next = new Set(current);
                        next.add(extra.id);
                        return next;
                      });
                    }}
                  />
                </button>
              )}
              <figcaption className="break-words text-sm leading-5 text-gray-600 dark:text-gray-400">
                {extra.image.filename}
              </figcaption>
            </figure>
          ))}
        </div>
      )}
      {textOutputContent}
    </div>
  );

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
  }, [details, detailsLoading, isSummary, onLoadToolDetails, tool]);

  const renderDetailsContent = useCallback(
    () => {
      if (!activeTool) {
        return (
          <div className="space-y-2 text-sm text-gray-500 dark:text-gray-400">
            <div>{detailsLoading ? "Loading tool details…" : detailsError ?? "Tool details are unavailable"}</div>
            {detailsError && !detailsLoading && (
              <Button type="button" size="sm" onClick={() => void loadDetails()}>
                Retry
              </Button>
            )}
          </div>
        );
      }

      const showInputSection = hasMeaningfulInput || hasStructuredInput || hasFallbackExecutionType;

      return (
        <div className={toolPanelClassName} data-tool-panel-tone="neutral">
          {showInputSection && (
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
          {!showInputSection && !hasOutput && (
            <div className="text-sm text-gray-500 dark:text-gray-400">No additional details.</div>
          )}
        </div>
      );
    },
    [
      activeTool,
      detailsError,
      detailsLoading,
      hasFallbackExecutionType,
      hasMeaningfulInput,
      hasOutput,
      hasStructuredInput,
      inputContent,
      loadDetails,
      meta.outputLabel,
      outputContent,
    ],
  );

  return (
    <div
      className="group"
      data-entry-type="tool"
      data-tool-kind={meta.kind}
      data-tool-status={tool.status}
    >
      <div className="min-w-0 w-full">
        {canExpand ? (
          <LazyDetails
            summary={inputSummary}
            renderContent={renderDetailsContent}
            onOpen={() => void loadDetails()}
            contentRevision={contentRevision}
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
      <ImageViewerModal
        image={selectedImage ? {
          src: `data:${selectedImage.mimeType};base64,${selectedImage.data}`,
          alt: selectedImage.filename,
          title: selectedImage.filename,
          mimeType: selectedImage.mimeType,
          description: `${Math.max(1, Math.round(selectedImage.size / 1024))} KB`,
        } : null}
        onClose={() => setSelectedImage(null)}
      />
    </div>
  );
});
