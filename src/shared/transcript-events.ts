import type { TranscriptMessage } from "./transcript-attachments";
import type { ConversationLogEntry } from "./conversation";
import {
  compareTranscriptRecords as compareRecords,
  isCountedAssistantResponse,
  type ChatTranscript,
} from "./chat-transcript";
import {
  mergeToolCallDisplayData,
  type ToolCallDisplayData,
} from "./tool-call";

export type TranscriptStreamEvent =
  | {
      type: "transcript.message";
      message: TranscriptMessage;
    }
  | {
      type: "transcript.message.delta";
      messageId: string;
      role: TranscriptMessage["role"];
      delta: string;
      baseLength: number;
      messageTimestamp: string;
    }
  | {
      type: "transcript.tool";
      tool: ToolCallDisplayData;
    }
  | {
      type: "transcript.log";
      log: ConversationLogEntry;
    }
  | {
      type: "transcript.log.delta";
      logId: string;
      level: ConversationLogEntry["level"];
      message: string;
      logKind: string;
      delta: string;
      baseLength: number;
      logTimestamp: string;
    };

export interface TranscriptStreamUpdate {
  transcript: ChatTranscript;
  gapDetected: boolean;
}

function findLastRecordIndex<T extends { id: string }>(
  records: readonly T[],
  id: string,
): number {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    if (records[index]!.id === id) {
      return index;
    }
  }
  return -1;
}

function upsertRecord<T extends { id: string; timestamp: string }>(
  records: T[],
  incoming: T,
  knownIndex?: number,
): { records: T[]; added: boolean; previous: T | undefined } {
  const existingIndex = knownIndex ?? findLastRecordIndex(records, incoming.id);
  if (existingIndex < 0) {
    const last = records[records.length - 1];
    if (!last || compareRecords(last, incoming) <= 0) {
      return {
        records: [...records, incoming],
        added: true,
        previous: undefined,
      };
    }
    const nextRecords = [...records, incoming];
    nextRecords.sort(compareRecords);
    return {
      records: nextRecords,
      added: true,
      previous: undefined,
    };
  }

  const previous = records[existingIndex];
  const nextRecords = records.slice();
  nextRecords[existingIndex] = incoming;
  const inOrder = (
    existingIndex === 0 || compareRecords(nextRecords[existingIndex - 1]!, incoming) <= 0
  ) && (
    existingIndex === nextRecords.length - 1 || compareRecords(incoming, nextRecords[existingIndex + 1]!) <= 0
  );
  if (!inOrder) {
    nextRecords.sort(compareRecords);
  }
  return {
    records: nextRecords,
    added: false,
    previous,
  };
}

function withCollections(
  current: ChatTranscript,
  collections: Partial<Pick<ChatTranscript, "messages" | "logs" | "toolCalls">>,
  addedEntries = 0,
  responseCountDelta = 0,
): ChatTranscript {
  const loadedResponses = responseCountDelta === 0
    ? current.loadedResponses
    : Math.max(0, current.loadedResponses + responseCountDelta);
  return {
    ...current,
    ...collections,
    totalEntries: current.totalEntries + addedEntries,
    loadedResponses,
    totalResponses: Math.max(
      loadedResponses,
      current.totalResponses + responseCountDelta,
    ),
  };
}

function applyMessageUpsert(
  current: ChatTranscript,
  message: TranscriptMessage,
  knownIndex?: number,
): TranscriptStreamUpdate {
  const result = upsertRecord(current.messages, message, knownIndex);
  return {
    transcript: withCollections(
      current,
      { messages: result.records },
      result.added ? 1 : 0,
      Number(isCountedAssistantResponse(message))
        - Number(result.previous !== undefined && isCountedAssistantResponse(result.previous)),
    ),
    gapDetected: false,
  };
}

function applyLogUpsert(
  current: ChatTranscript,
  log: ConversationLogEntry,
  knownIndex?: number,
): TranscriptStreamUpdate {
  const result = upsertRecord(current.logs, log, knownIndex);
  return {
    transcript: withCollections(
      current,
      { logs: result.records },
      result.added ? 1 : 0,
    ),
    gapDetected: false,
  };
}

export function applyTranscriptStreamEvent(
  current: ChatTranscript,
  event: TranscriptStreamEvent,
): TranscriptStreamUpdate {
  switch (event.type) {
    case "transcript.message": {
      return applyMessageUpsert(current, event.message);
    }
    case "transcript.message.delta": {
      const existingIndex = findLastRecordIndex(current.messages, event.messageId);
      const existingContent = existingIndex < 0
        ? ""
        : current.messages[existingIndex]!.content;
      if (existingContent.length !== event.baseLength) {
        return { transcript: current, gapDetected: true };
      }
      const message: TranscriptMessage = {
        ...(existingIndex < 0 ? {} : current.messages[existingIndex]),
        id: event.messageId,
        role: event.role,
        content: `${existingContent}${event.delta}`,
        timestamp: existingIndex < 0
          ? event.messageTimestamp
          : current.messages[existingIndex]!.timestamp,
      };
      return applyMessageUpsert(current, message, existingIndex);
    }
    case "transcript.tool": {
      const existingIndex = findLastRecordIndex(current.toolCalls, event.tool.id);
      const existing = existingIndex < 0 ? undefined : current.toolCalls[existingIndex];
      const tool = mergeToolCallDisplayData(existing, event.tool);
      const result = upsertRecord(current.toolCalls, tool, existingIndex);
      return {
        transcript: withCollections(
          current,
          { toolCalls: result.records },
          result.added ? 1 : 0,
        ),
        gapDetected: false,
      };
    }
    case "transcript.log": {
      return applyLogUpsert(current, event.log);
    }
    case "transcript.log.delta": {
      const existingIndex = findLastRecordIndex(current.logs, event.logId);
      const existingContent = existingIndex < 0
        ? ""
        : current.logs[existingIndex]!.details?.["responseContent"];
      if (typeof existingContent !== "string" || existingContent.length !== event.baseLength) {
        return { transcript: current, gapDetected: true };
      }
      const log: ConversationLogEntry = {
        ...(existingIndex < 0 ? {} : current.logs[existingIndex]),
        id: event.logId,
        level: event.level,
        message: event.message,
        details: {
          ...(existingIndex < 0 ? {} : current.logs[existingIndex]!.details),
          logKind: event.logKind,
          responseContent: `${existingContent}${event.delta}`,
        },
        timestamp: existingIndex < 0
          ? event.logTimestamp
          : current.logs[existingIndex]!.timestamp,
      };
      return applyLogUpsert(current, log, existingIndex);
    }
  }
}
