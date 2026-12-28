import type { InlineMessageAttachment } from "./message-attachments";
import { htmlToolSummaryInput, isHtmlToolName } from "./html-render";
import {
  compactToolSummaryInput,
  getToolCallOutputLabel,
  getToolCallSummary,
  inferToolCallKind,
  type ToolCallKind,
} from "./tool-call-presentation";

export interface ToolCallImagePreviewExtra {
  id: string;
  type: "image_preview";
  image: InlineMessageAttachment;
  sourcePath?: string;
}

export type ToolCallExtra = ToolCallImagePreviewExtra;

export interface ToolCallRecord {
  id: string;
  name: string;
  input?: unknown;
  output?: unknown;
  status: "pending" | "running" | "completed" | "failed";
  timestamp: string;
  completedAt?: string;
  extras?: ToolCallExtra[];
  /** Server-side revision used to invalidate cached lazy details. */
  detailRevision?: string;
}

/**
 * Lightweight browser representation used by paginated chat transcripts.
 * Tool inputs are included so collapsed rows can be described accurately;
 * outputs and image bytes stay on the server until details or a preview are shown.
 */
export interface ToolCallSummary {
  id: string;
  name: string;
  input?: unknown;
  status: ToolCallRecord["status"];
  timestamp: string;
  completedAt?: string;
  summary: string;
  kind: ToolCallKind;
  outputLabel: string;
  outputType: "text" | "json";
  hasInput: boolean;
  hasOutput: boolean;
  hasImagePreview?: boolean;
  detailRevision?: string;
  detailAvailable: true;
}

export type ToolCallDisplayData = ToolCallRecord | ToolCallSummary;

export function isToolCallSummary(value: ToolCallDisplayData): value is ToolCallSummary {
  return "detailAvailable" in value && value.detailAvailable === true;
}

export function hasToolCallImagePreview(tool: ToolCallDisplayData): boolean {
  if (isHtmlToolName(tool.name) && tool.name.endsWith("_preview")) return false;
  return isToolCallSummary(tool)
    ? tool.hasImagePreview === true
    : tool.extras?.some((extra) => extra.type === "image_preview" && extra.image.data.length > 0) === true;
}

export function isToolCallDetailsStale(
  summary: ToolCallSummary,
  details: ToolCallRecord,
): boolean {
  return (
    details.status !== summary.status
    || (summary.hasInput && details.input === undefined)
    || (summary.hasOutput && details.output === undefined)
    || (summary.hasImagePreview === true && !hasToolCallImagePreview(details))
    || (
      summary.detailRevision !== undefined
      && details.detailRevision !== summary.detailRevision
    )
  );
}

export function createToolCallSummary(
  tool: ToolCallRecord,
  metadata: {
    hasInput?: boolean;
    hasOutput?: boolean;
    hasImagePreview?: boolean;
    detailRevision?: string;
    resolvedTargetName?: string;
  } = {},
): ToolCallSummary {
  const summaryTool = { ...tool, input: htmlToolSummaryInput(tool.name, tool.input) };
  const hasImagePreview = !(isHtmlToolName(tool.name) && tool.name.endsWith("_preview"))
    && (metadata.hasImagePreview ?? hasToolCallImagePreview(tool));
  const kind = inferToolCallKind(summaryTool, { hasImagePreview });
  const compactInput = compactToolSummaryInput(summaryTool, kind);
  const detailRevision = metadata.detailRevision ?? tool.detailRevision;
  const summaryContext = {
    hasImagePreview,
    ...(metadata.resolvedTargetName !== undefined ? { resolvedTargetName: metadata.resolvedTargetName } : {}),
  };
  return {
    id: tool.id,
    name: tool.name,
    ...(compactInput !== undefined ? { input: compactInput } : {}),
    status: tool.status,
    timestamp: tool.timestamp,
    ...(tool.completedAt !== undefined ? { completedAt: tool.completedAt } : {}),
    summary: getToolCallSummary(summaryTool, kind, summaryContext),
    kind,
    outputLabel: getToolCallOutputLabel(kind, tool.status),
    outputType: typeof tool.output === "string" ? "text" : "json",
    hasInput: metadata.hasInput ?? tool.input !== undefined,
    hasOutput: metadata.hasOutput ?? tool.output !== undefined,
    ...(hasImagePreview ? { hasImagePreview: true } : {}),
    ...(detailRevision !== undefined ? { detailRevision } : {}),
    detailAvailable: true,
  };
}

function isNonNullObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isEmptyObject(value: unknown): value is Record<string, never> {
  return isNonNullObject(value) && Object.keys(value).length === 0;
}

function mergeToolValue<T>(existing: T | undefined, incoming: T | undefined): T | undefined {
  if (incoming === undefined) {
    return existing;
  }
  if (isEmptyObject(incoming) && existing !== undefined && !isEmptyObject(existing)) {
    return existing;
  }
  return incoming;
}

function mergeToolCallExtras(
  existing: ToolCallExtra[] | undefined,
  incoming: ToolCallExtra[] | undefined,
): ToolCallExtra[] | undefined {
  if (incoming === undefined) {
    return existing;
  }
  if (existing === undefined || existing.length === 0) {
    return incoming;
  }

  let merged = [...existing];
  for (const extra of incoming) {
    merged = upsertToolCallExtra(merged, extra);
  }
  return merged;
}

function mergeToolStatus(
  existing: ToolCallRecord["status"],
  incoming: ToolCallRecord["status"],
): ToolCallRecord["status"] {
  if (isTerminalToolStatus(existing) && !isTerminalToolStatus(incoming)) {
    return existing;
  }
  return incoming;
}

function pickToolStartTimestamp(
  existingTimestamp: string,
  incomingTimestamp: string,
): string {
  if (!existingTimestamp) {
    return incomingTimestamp;
  }
  if (!incomingTimestamp) {
    return existingTimestamp;
  }
  return existingTimestamp.localeCompare(incomingTimestamp) <= 0
    ? existingTimestamp
    : incomingTimestamp;
}

function pickToolCompletedAt(
  existingCompletedAt: string | undefined,
  incomingCompletedAt: string | undefined,
): string | undefined {
  if (!existingCompletedAt) {
    return incomingCompletedAt;
  }
  if (!incomingCompletedAt) {
    return existingCompletedAt;
  }
  return existingCompletedAt.localeCompare(incomingCompletedAt) >= 0
    ? existingCompletedAt
    : incomingCompletedAt;
}

function sortToolCalls<T extends ToolCallRecord>(toolCalls: T[]): T[] {
  return [...toolCalls].sort((left, right) => left.timestamp.localeCompare(right.timestamp));
}

function mergeToolCallRecordMap<T extends ToolCallRecord>(toolCalls: T[]): Map<string, T> {
  const toolCallsById = new Map<string, T>();
  for (const toolCall of toolCalls) {
    toolCallsById.set(
      toolCall.id,
      mergeToolCallRecord(toolCallsById.get(toolCall.id), toolCall),
    );
  }
  return toolCallsById;
}

export function upsertToolCallExtra(
  extras: ToolCallExtra[] | undefined,
  extra: ToolCallExtra,
): ToolCallExtra[] {
  const existing = extras ?? [];
  const index = existing.findIndex((entry) => entry.id === extra.id);
  if (index >= 0) {
    return existing.map((entry, entryIndex) => entryIndex === index ? extra : entry);
  }
  return [...existing, extra];
}

export function mergeToolCallRecord<T extends ToolCallRecord>(
  existing: T | undefined,
  incoming: T,
): T {
  if (!existing) {
    return incoming;
  }

  const mergedInput = mergeToolValue(existing.input, incoming.input) ?? incoming.input;
  const mergedOutput = mergeToolValue(existing.output, incoming.output);
  const mergedExtras = mergeToolCallExtras(existing.extras, incoming.extras);
  const mergedCompletedAt = pickToolCompletedAt(existing.completedAt, incoming.completedAt);

  const merged: T = {
    ...existing,
    ...incoming,
    timestamp: pickToolStartTimestamp(existing.timestamp, incoming.timestamp),
    ...(mergedCompletedAt !== undefined ? { completedAt: mergedCompletedAt } : {}),
    input: mergedInput,
    status: mergeToolStatus(existing.status, incoming.status),
    ...(mergedOutput !== undefined ? { output: mergedOutput } : {}),
    ...(mergedExtras !== undefined ? { extras: mergedExtras } : {}),
  };
  if (incoming.detailRevision === undefined) {
    delete merged.detailRevision;
  }
  return merged;
}

function isTerminalToolStatus(status: ToolCallRecord["status"]): boolean {
  return status === "completed" || status === "failed";
}

function mergeToolCallSummaries(
  existing: ToolCallSummary,
  incoming: ToolCallSummary,
): ToolCallSummary {
  const existingActivity = existing.completedAt ?? existing.timestamp;
  const incomingActivity = incoming.completedAt ?? incoming.timestamp;
  const latest = incomingActivity.localeCompare(existingActivity) >= 0 ? incoming : existing;
  const timestamp = pickToolStartTimestamp(existing.timestamp, incoming.timestamp);
  const completedAt = pickToolCompletedAt(existing.completedAt, incoming.completedAt);
  const status = isTerminalToolStatus(existing.status) && !isTerminalToolStatus(incoming.status)
    ? existing.status
    : isTerminalToolStatus(incoming.status) && !isTerminalToolStatus(existing.status)
      ? incoming.status
      : latest.status;
  const selected = status === latest.status
    ? latest
    : status === existing.status
      ? existing
      : incoming;
  const input = latest === incoming
    ? mergeToolValue(existing.input, incoming.input)
    : mergeToolValue(incoming.input, existing.input);
  const displayTool: ToolCallRecord = {
    id: selected.id,
    name: selected.name,
    status,
    timestamp,
    ...(completedAt !== undefined ? { completedAt } : {}),
    ...(input !== undefined ? { input } : {}),
  };
  const hasImagePreview = !(isHtmlToolName(selected.name) && selected.name.endsWith("_preview"))
    && (existing.hasImagePreview === true || incoming.hasImagePreview === true);
  const other = selected === incoming ? existing : incoming;
  const knownKind = selected.kind !== "unknown"
    ? selected.kind
    : other.kind !== "unknown"
      ? other.kind
      : undefined;
  const kind = hasImagePreview
    ? "view_image"
    : knownKind ?? inferToolCallKind(displayTool, { hasImagePreview });
  const summary = input !== undefined
    ? getToolCallSummary(displayTool, kind, { hasImagePreview })
    : hasImagePreview && !selected.hasImagePreview
      ? (other.hasImagePreview && other.summary
        ? other.summary
        : getToolCallSummary(displayTool, kind, { hasImagePreview }))
      : kind !== selected.kind || !selected.summary
        ? (kind === other.kind && other.summary
          ? other.summary
          : getToolCallSummary(displayTool, kind, { hasImagePreview }))
        : selected.summary;

  return {
    ...selected,
    timestamp,
    ...(completedAt !== undefined ? { completedAt } : {}),
    ...(input !== undefined ? { input } : {}),
    status,
    summary,
    kind,
    outputLabel: getToolCallOutputLabel(kind, status),
    hasInput: existing.hasInput || incoming.hasInput || input !== undefined,
    hasOutput: existing.hasOutput || incoming.hasOutput,
    ...(hasImagePreview ? { hasImagePreview: true } : {}),
    ...(selected.detailRevision === undefined
      ? (existing.detailRevision !== undefined
        ? { detailRevision: existing.detailRevision }
        : incoming.detailRevision !== undefined
          ? { detailRevision: incoming.detailRevision }
          : {})
      : {}),
    detailAvailable: true,
  };
}

function toToolCallRecord(value: ToolCallRecord): ToolCallRecord {
  const displayValue = value as ToolCallRecord & Partial<ToolCallSummary>;
  const {
    summary: _summary,
    kind: _kind,
    outputLabel: _outputLabel,
    outputType: _outputType,
    hasInput: _hasInput,
    hasOutput: _hasOutput,
    hasImagePreview: _hasImagePreview,
    detailAvailable: _detailAvailable,
    ...record
  } = displayValue;
  return record;
}

export function mergeToolCallDisplayData(
  existing: ToolCallDisplayData | undefined,
  incoming: ToolCallDisplayData,
): ToolCallDisplayData {
  if (!existing) {
    return incoming;
  }
  if (isToolCallSummary(existing) && isToolCallSummary(incoming)) {
    return mergeToolCallSummaries(existing, incoming);
  }
  if (isToolCallSummary(existing)) {
    return toToolCallRecord(mergeToolCallRecord<ToolCallRecord>(
      existing as ToolCallRecord,
      incoming as ToolCallRecord,
    ));
  }
  if (isToolCallSummary(incoming)) {
    if (isToolCallDetailsStale(incoming, existing)) {
      return mergeToolCallSummaries(createToolCallSummary(existing), incoming);
    }
    return toToolCallRecord(mergeToolCallRecord<ToolCallRecord>(
      incoming as ToolCallRecord,
      existing,
    ));
  }
  return toToolCallRecord(mergeToolCallRecord(existing, incoming));
}

export function mergeToolCallRecords<T extends ToolCallRecord>(
  existing: T[],
  incoming: T[],
): T[] {
  const merged = mergeToolCallRecordMap(existing);
  for (const toolCall of incoming) {
    merged.set(toolCall.id, mergeToolCallRecord(merged.get(toolCall.id), toolCall));
  }
  return sortToolCalls(Array.from(merged.values()));
}
