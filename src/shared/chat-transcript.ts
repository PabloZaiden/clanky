import type { ChatMetadata } from "./chat";
import type { StreamPosition } from "./stream-position";
import type { PersistedMessage, ConversationLogEntry } from "./conversation";
import type { TranscriptMessage } from "./transcript-attachments";
import {
  mergeToolCallDisplayData,
  type ToolCallDisplayData,
  type ToolCallRecord,
} from "./tool-call";

export type TranscriptEntryKind = "message" | "tool" | "log";

export type TranscriptEntryPayload = PersistedMessage | ConversationLogEntry | ToolCallRecord;

export const TRANSCRIPT_PAGE_SIZE = 100;

export interface TranscriptSnapshotOptions {
  full?: boolean;
  before?: string;
  since?: string;
}

export interface TranscriptEntryUpsert {
  id: string;
  kind: TranscriptEntryKind;
  timestamp: string;
  payload: TranscriptEntryPayload;
  /**
   * Existing entries keep their database sequence. New live entries may
   * provide one so the persistence layer does not need to scan the resource.
   */
  sequence?: number;
}

export interface TranscriptEntryDelete {
  id: string;
  kind: TranscriptEntryKind;
}

export interface TranscriptChangeSet {
  upserts: TranscriptEntryUpsert[];
  deletes: TranscriptEntryDelete[];
  entryCount: number;
  revision?: string;
}

export function createTranscriptChangeSet(
  state: {
    messages: PersistedMessage[];
    logs: ConversationLogEntry[];
    toolCalls: ToolCallRecord[];
  },
  upserts: TranscriptEntryUpsert[] = [],
  deletes: TranscriptEntryDelete[] = [],
): TranscriptChangeSet {
  return {
    upserts,
    deletes,
    entryCount: state.messages.length + state.logs.length + state.toolCalls.length,
  };
}

export interface ChatTranscriptStorageEntry {
  id: string;
  kind: TranscriptEntryKind;
  timestamp: string;
  sequence: number;
  payload: unknown;
  /** Normalized tool metadata/input; output and extras are omitted from snapshots. */
  tool?: ToolCallRecord;
  toolHasInput?: boolean;
  toolHasOutput?: boolean;
  toolHasImagePreview?: boolean;
  toolResolvedTargetName?: string;
}

export interface ChatTranscript {
  messages: TranscriptMessage[];
  openQuestionMessages?: TranscriptMessage[];
  logs: ConversationLogEntry[];
  toolCalls: ToolCallDisplayData[];
  revision: string;
  position: StreamPosition;
  totalEntries: number;
  isPartial: boolean;
  loadedResponses: number;
  totalResponses: number;
  hasOlder: boolean;
  nextCursor?: string;
}

export interface ChatSnapshot extends ChatMetadata {
  transcript: ChatTranscript;
}

export function isCountedAssistantResponse(
  message: Pick<TranscriptMessage, "attachments" | "content" | "role">,
): boolean {
  return message.role === "assistant"
    && (message.content.length > 0 || (message.attachments?.length ?? 0) > 0);
}

export function compareTranscriptTimestamps(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function compareTranscriptRecords(
  left: { id: string; timestamp: string },
  right: { id: string; timestamp: string },
): number {
  return compareTranscriptTimestamps(left.timestamp, right.timestamp);
}

export function mergeTranscriptSnapshot(
  current: ChatTranscript | null | undefined,
  older: ChatTranscript,
): ChatTranscript {
  if (
    !current
    || (
      current.revision.length === 0
      && current.totalEntries === 0
      && current.messages.length === 0
      && current.logs.length === 0
      && current.toolCalls.length === 0
    )
  ) {
    return older;
  }

  const messages = mergeTranscriptIncomingRecords(older.messages, current.messages);
  const logs = mergeTranscriptIncomingRecords(older.logs, current.logs);
  const toolCalls = mergeTranscriptToolCalls(older.toolCalls, current.toolCalls);
  const loadedResponses = countAssistantResponses(messages);
  const { totalResponses, openQuestionMessages } = current;
  const isPartial = loadedResponses < totalResponses;
  const nextCursor = isPartial ? older.nextCursor : undefined;

  return {
    messages,
    ...(openQuestionMessages?.length ? { openQuestionMessages } : {}),
    logs,
    toolCalls,
    revision: current.revision,
    position: current.position,
    totalEntries: current.totalEntries,
    isPartial,
    loadedResponses,
    totalResponses,
    hasOlder: isPartial && Boolean(nextCursor),
    ...(nextCursor ? { nextCursor } : {}),
  };
}

function countAssistantResponses(messages: TranscriptMessage[]): number {
  return messages.reduce(
    (count, message) => count + (isCountedAssistantResponse(message) ? 1 : 0),
    0,
  );
}

export function mergeTranscriptIncomingRecords<T extends { id: string; timestamp: string }>(
  current: T[],
  incoming: T[],
): T[] {
  const merged = new Map<string, T>();
  for (const item of current) {
    merged.set(item.id, item);
  }
  for (const item of incoming) {
    merged.set(item.id, item);
  }
  return Array.from(merged.values()).sort(compareTranscriptRecords);
}

export function mergeTranscriptToolCalls(
  current: ToolCallDisplayData[],
  incoming: ToolCallDisplayData[],
): ToolCallDisplayData[] {
  const merged = new Map<string, ToolCallDisplayData>();
  for (const toolCall of current) {
    merged.set(toolCall.id, toolCall);
  }
  for (const toolCall of incoming) {
    const existing = merged.get(toolCall.id);
    merged.set(
      toolCall.id,
      existing ? mergeToolCallDisplayData(existing, toolCall) : toolCall,
    );
  }
  return Array.from(merged.values()).sort(compareTranscriptRecords);
}

export function shouldIncludeConversationTranscriptLog(log: ConversationLogEntry): boolean {
  const logKind = log.details?.["logKind"];
  if (
    logKind === "tool"
    || logKind === "response"
    || logKind === "system"
  ) {
    return false;
  }

  if (log.level === "error" && logKind === "subagent-error") return true;

  return log.level === "agent" || log.level === "user";
}
