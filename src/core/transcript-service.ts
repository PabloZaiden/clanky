import { createHash } from "node:crypto";
import {
  TRANSCRIPT_PAGE_SIZE,
  createToolCallSummary,
  isCountedAssistantResponse,
  mergeTranscriptIncomingRecords,
} from "@/shared";
import type {
  ChatTranscript,
  ChatTranscriptStorageEntry,
  PersistedMessage,
  ConversationLogEntry,
  TranscriptSnapshotOptions,
  ToolCallRecord,
} from "@/shared";
import type { TranscriptEntriesPage } from "../persistence/transcripts/types";
import type { LiveTranscriptState } from "./transcript-stream-projection";

export function withLiveToolCallRevision(tool: ToolCallRecord): ToolCallRecord {
  const { id, name, status, timestamp, input, output, extras } = tool;
  return {
    ...tool,
    detailRevision: createHash("sha256")
      .update(JSON.stringify({ id, name, status, timestamp, input, output, extras }))
      .digest("hex"),
  };
}

export function canServeLiveTranscriptWithoutStorageRead(
  live: LiveTranscriptState,
  window: TranscriptSnapshotOptions = {},
): boolean {
  if (window.before || window.since) {
    return false;
  }
  if (live.truncated?.messages || live.truncated?.logs || live.truncated?.toolCalls) {
    return false;
  }
  if (window.full) {
    return true;
  }
  return live.messages.filter(isCountedAssistantResponse).length <= TRANSCRIPT_PAGE_SIZE;
}

export function createTranscriptFromLiveState(
  live: LiveTranscriptState,
  options: {
    persistedRevision: string;
    shouldIncludeLog?: (entry: ConversationLogEntry) => boolean;
  },
): ChatTranscript {
  const messages = mergeTranscriptIncomingRecords([], live.messages);
  const logs = mergeTranscriptIncomingRecords(
    [],
    options.shouldIncludeLog ? live.logs.filter(options.shouldIncludeLog) : live.logs,
  );
  const toolCalls = mergeTranscriptIncomingRecords(
    [],
    live.toolCalls.map((tool) => createToolCallSummary(withLiveToolCallRevision(tool))),
  );
  const totalResponses = messages.filter(isCountedAssistantResponse).length;
  return {
    messages,
    logs,
    toolCalls,
    position: live.position,
    revision: `${options.persistedRevision}:${live.position.epoch}:${String(live.position.revision)}`,
    loadedResponses: totalResponses,
    totalResponses,
    totalEntries: live.messages.length + live.logs.length + live.toolCalls.length,
    isPartial: false,
    hasOlder: false,
  };
}

export function includeLiveTranscript(
  persisted: ChatTranscript,
  live: LiveTranscriptState | undefined,
  options: {
    window: TranscriptSnapshotOptions;
    shouldIncludeLog?: (entry: ConversationLogEntry) => boolean;
  },
): ChatTranscript {
  if (!live) return persisted;
  const revision = `${persisted.revision}:${live.position.epoch}:${String(live.position.revision)}`;
  if (options.window.before) {
    const liveTools = new Map(live.toolCalls.map((tool) => [tool.id, tool]));
    return {
      ...persisted,
      revision,
      toolCalls: persisted.toolCalls.map((tool) => {
        const current = liveTools.get(tool.id);
        return current ? createToolCallSummary(withLiveToolCallRevision(current)) : tool;
      }),
    };
  }
  const boundary = persisted.isPartial
    ? [...persisted.messages, ...persisted.logs, ...persisted.toolCalls].reduce<string | undefined>(
      (earliest, entry) => !earliest || entry.timestamp < earliest ? entry.timestamp : earliest,
      undefined,
    )
    : undefined;
  const inWindow = (entry: { timestamp: string }) => !boundary || entry.timestamp >= boundary;
  const liveMessagesInWindow = live.messages.filter(inWindow);
  const liveLogsInWindow = live.logs.filter((entry) =>
    inWindow(entry) && (!options.shouldIncludeLog || options.shouldIncludeLog(entry)),
  );
  const liveToolsInWindow = live.toolCalls
    .filter(inWindow)
    .map((tool) => createToolCallSummary(withLiveToolCallRevision(tool)));

  const messages = mergeTranscriptIncomingRecords(
    live.truncated?.messages ? persisted.messages : [],
    liveMessagesInWindow,
  );
  const logs = mergeTranscriptIncomingRecords(
    live.truncated?.logs ? persisted.logs : [],
    liveLogsInWindow,
  );
  const toolCalls = mergeTranscriptIncomingRecords(
    live.truncated?.toolCalls ? persisted.toolCalls : [],
    liveToolsInWindow,
  );

  const loadedResponses = messages.filter(isCountedAssistantResponse).length;
  const unpersistedMessages = live.unpersisted?.messages;
  let totalResponses: number;
  if (live.truncated?.messages) {
    const persistedCountedIds = new Set(
      persisted.messages.filter(isCountedAssistantResponse).map((message) => message.id),
    );
    const newLiveResponsesInWindow = unpersistedMessages
      ? liveMessagesInWindow.filter(
        (message) =>
          unpersistedMessages.has(message.id)
          && isCountedAssistantResponse(message)
          && !persistedCountedIds.has(message.id),
      ).length
      : 0;
    totalResponses = Math.max(persisted.totalResponses + newLiveResponsesInWindow, loadedResponses);
  } else {
    totalResponses = live.messages.filter(isCountedAssistantResponse).length;
  }

  const anyTruncated = Boolean(
    live.truncated?.messages || live.truncated?.logs || live.truncated?.toolCalls,
  );
  let totalEntries: number;
  if (anyTruncated) {
    const persistedMessageIds = new Set(persisted.messages.map((message) => message.id));
    const persistedLogIds = new Set(persisted.logs.map((entry) => entry.id));
    const persistedToolIds = new Set(persisted.toolCalls.map((tool) => tool.id));
    const unpersistedLogs = live.unpersisted?.logs;
    const unpersistedToolCalls = live.unpersisted?.toolCalls;
    const newLiveEntriesInWindow =
      (unpersistedMessages
        ? liveMessagesInWindow.filter((message) => unpersistedMessages.has(message.id) && !persistedMessageIds.has(message.id)).length
        : 0)
      + (unpersistedLogs
        ? liveLogsInWindow.filter((entry) => unpersistedLogs.has(entry.id) && !persistedLogIds.has(entry.id)).length
        : 0)
      + (unpersistedToolCalls
        ? liveToolsInWindow.filter((tool) => unpersistedToolCalls.has(tool.id) && !persistedToolIds.has(tool.id)).length
        : 0);
    totalEntries = Math.max(
      persisted.totalEntries + newLiveEntriesInWindow,
      messages.length + logs.length + toolCalls.length,
    );
  } else {
    totalEntries = live.messages.length + live.logs.length + live.toolCalls.length;
  }

  const isPartial = loadedResponses < totalResponses;
  const { nextCursor, ...storedWindow } = persisted;
  return {
    ...storedWindow,
    messages,
    logs,
    toolCalls,
    position: live.position,
    revision,
    loadedResponses,
    totalResponses,
    totalEntries,
    isPartial,
    hasOlder: isPartial && persisted.hasOlder,
    ...(isPartial && nextCursor ? { nextCursor } : {}),
  };
}

type TranscriptEntry =
  | {
      kind: "message";
      id: string;
      timestamp: string;
      sequence: number;
      message: PersistedMessage;
    }
  | {
      kind: "tool";
      id: string;
      timestamp: string;
      sequence: number;
      tool: ToolCallRecord;
      hasOutput?: boolean;
      hasImagePreview?: boolean;
    }
  | {
      kind: "log";
      id: string;
      timestamp: string;
      sequence: number;
      log: ConversationLogEntry;
    };

export function getTranscriptSnapshotEtag(
  transcriptRevision: string,
  snapshotState: unknown,
  window: TranscriptSnapshotOptions = {},
): string {
  const windowKey = window.full ? "full" : window.before ? "page" : window.since ? "range" : "latest";
  const stateRevision = createHash("sha256")
    // Invalidate cached inline attachments even when stored history is unchanged.
    .update(JSON.stringify({ snapshotState, window, representation: "attachment-references-v2" }) ?? "undefined")
    .digest("hex")
    .slice(0, 16);
  return `${transcriptRevision}:state-${stateRevision}:${windowKey}`;
}

function compareTranscriptEntries(left: TranscriptEntry, right: TranscriptEntry): number {
  const byTimestamp = left.timestamp.localeCompare(right.timestamp);
  if (byTimestamp !== 0) {
    return byTimestamp;
  }
  const bySequence = left.sequence - right.sequence;
  if (bySequence !== 0) {
    return bySequence;
  }
  const byKind = left.kind.localeCompare(right.kind);
  return byKind !== 0 ? byKind : left.id.localeCompare(right.id);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function createTranscriptEntryFromStorage(
  entry: ChatTranscriptStorageEntry,
  shouldIncludeLog: (entry: ConversationLogEntry) => boolean,
): TranscriptEntry | null {
  if (entry.kind === "message" && isRecord(entry.payload)) {
    return {
      kind: "message",
      id: entry.id,
      timestamp: entry.timestamp,
      sequence: entry.sequence,
      message: entry.payload as unknown as PersistedMessage,
    };
  }
  if (entry.kind === "tool" && (entry.tool || isRecord(entry.payload))) {
    return {
      kind: "tool",
      id: entry.id,
      timestamp: entry.timestamp,
      sequence: entry.sequence,
      tool: (entry.tool ?? entry.payload) as ToolCallRecord,
      ...(entry.toolHasOutput !== undefined ? { hasOutput: entry.toolHasOutput } : {}),
      ...(entry.toolHasImagePreview !== undefined ? { hasImagePreview: entry.toolHasImagePreview } : {}),
    };
  }
  if (entry.kind === "log" && isRecord(entry.payload)) {
    const logEntry = entry.payload as unknown as ConversationLogEntry;
    return shouldIncludeLog(logEntry)
      ? {
          kind: "log",
          id: entry.id,
          timestamp: entry.timestamp,
          sequence: entry.sequence,
          log: logEntry,
        }
      : null;
  }
  return null;
}

export function createTranscriptFromStorageEntries(
  entries: ChatTranscriptStorageEntry[],
  options: {
    revision: string;
    totalEntries: number;
    totalResponses?: number;
    hasOlder?: boolean;
    nextCursor?: string;
    isPartial?: boolean;
  },
  shouldIncludeLog: (entry: ConversationLogEntry) => boolean = () => true,
): ChatTranscript {
  const transcriptEntries = entries
    .map((entry) => createTranscriptEntryFromStorage(entry, shouldIncludeLog))
    .filter((entry): entry is TranscriptEntry => entry !== null)
    .sort(compareTranscriptEntries);

  const messages = transcriptEntries
      .filter((entry): entry is Extract<TranscriptEntry, { kind: "message" }> => entry.kind === "message")
      .map((entry) => entry.message);
  const logs = transcriptEntries
      .filter((entry): entry is Extract<TranscriptEntry, { kind: "log" }> => entry.kind === "log")
      .map((entry) => entry.log);
  const toolCalls = transcriptEntries
      .filter((entry): entry is Extract<TranscriptEntry, { kind: "tool" }> => entry.kind === "tool")
      .map((entry) => createToolCallSummary(entry.tool, {
        hasOutput: entry.hasOutput,
        hasImagePreview: entry.hasImagePreview,
      }));
  const loadedResponses = messages.filter(isCountedAssistantResponse).length;
  const totalResponses = options.totalResponses ?? loadedResponses;
  const isPartial = options.isPartial ?? totalResponses > loadedResponses;

  return {
    messages,
    logs,
    toolCalls,
    revision: options.revision,
    position: { epoch: options.revision, revision: 0 },
    totalEntries: options.totalEntries,
    isPartial,
    loadedResponses,
    totalResponses,
    hasOlder: options.hasOlder ?? false,
    ...(options.nextCursor ? { nextCursor: options.nextCursor } : {}),
  };
}

export function createTranscriptFromStoragePage(
  page: TranscriptEntriesPage,
  options: { revision: string; totalEntries: number },
  shouldIncludeLog: (entry: ConversationLogEntry) => boolean = () => true,
): ChatTranscript {
  return createTranscriptFromStorageEntries(
    page.entries,
    {
      ...options,
      totalResponses: page.totalResponses,
      hasOlder: page.hasOlder,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    },
    shouldIncludeLog,
  );
}
