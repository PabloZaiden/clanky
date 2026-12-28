import {
  compareTranscriptTimestamps,
  isCountedAssistantResponse,
  shouldIncludeConversationTranscriptLog,
  type LogLevel,
  type ToolCallDisplayData,
  type TranscriptMessage,
} from "@/shared";
import type { ConversationLogEntry } from "@/shared/conversation";
import type {
  EntryBase,
  GroupedEntryBase,
  DisplayEntry,
  ReasoningGroupEntryBase,
  ToolGroupEntryBase,
  WorkingGroupChildEntry,
  WorkingGroupEntryBase,
} from "./types";

const timeFormatter = new Intl.DateTimeFormat("en-US", {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

const dateTimeFormatter = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

export function isToolCallInProgress(tool: ToolCallDisplayData): boolean {
  return tool.status === "pending" || tool.status === "running";
}

/**
 * Format a timestamp label, including its local date when requested.
 */
export function formatTime(isoString: string, showDate = false): string {
  const date = new Date(isoString);
  return showDate ? dateTimeFormatter.format(date) : timeFormatter.format(date);
}

/**
 * Group timestamps by their absolute minute so repeated local clock values
 * across different dates or DST fall-back hours do not collapse together.
 */
function getTimestampMinuteBucket(date: Date): number {
  return Math.floor(date.getTime() / 60_000);
}

export function getLocalDateKey(date: Date): number {
  return date.getFullYear() * 10_000 + (date.getMonth() + 1) * 100 + date.getDate();
}

export function getLogLevelColor(level: LogLevel): string {
  switch (level) {
    case "agent":
      return "text-gray-900 dark:text-white";
    case "debug":
      return "text-gray-500 dark:text-gray-400";
    case "info":
      return "text-sky-700 dark:text-cyan-400";
    case "warn":
      return "text-amber-700 dark:text-yellow-400";
    case "error":
      return "text-red-700 dark:text-red-400";
    default:
      return "text-gray-600 dark:text-gray-400";
  }
}

/**
 * Preserve reasoning-run boundaries from the complete transcript sequence.
 * Every visible non-reasoning entry closes the current reasoning run.
 */
export function annotateReasoningBoundaries(sorted: EntryBase[]): EntryBase[] {
  const annotatedEntries = sorted.map((entry) =>
    entry.type === "log" && isReasoningLogEntry(entry.data)
      ? { ...entry }
      : entry,
  );
  let currentReasoningRun: Array<Extract<EntryBase, { type: "log" }>> = [];

  for (const entry of annotatedEntries) {
    if (entry.type === "log" && isReasoningLogEntry(entry.data)) {
      entry.reasoningGroupId = currentReasoningRun[0]?.reasoningGroupId ?? entry.data.id;
      currentReasoningRun.push(entry);
      continue;
    }

    if (currentReasoningRun.length === 0) {
      continue;
    }

    for (const reasoningEntry of currentReasoningRun) {
      reasoningEntry.reasoningEndTimestamp = entry.timestamp;
    }
    currentReasoningRun = [];
  }

  return annotatedEntries;
}

/**
 * Derive a grouping key for an entry. Two consecutive entries belong to
 * the same visual group (and thus collapse their headers) when their
 * keys are equal.
 *
 * - Messages group by role: "message|user" or "message|assistant"
 * - Tool groups have their own key.
 * - Log entries keep their own labels.
 */
export function getEntryGroupKey(entry: GroupedEntryBase): string {
  switch (entry.type) {
    case "message":
      return `message|${entry.data.role}`;
    case "tool-group":
      return "tool-group";
    case "reasoning-group":
      return "reasoning-group";
    case "working-group":
      return "working-group";
    case "log":
      return `log|${entry.data.id}`;
  }
}

function createToolGroupEntry(
  tools: ToolGroupEntryBase["tools"],
  isActive: boolean,
): ToolGroupEntryBase {
  const firstTool = tools[0]!;
  let lastTimestamp = firstTool.completedAt ?? firstTool.timestamp;
  for (const tool of tools) {
    const candidate = tool.completedAt ?? tool.timestamp;
    if (compareTranscriptTimestamps(candidate, lastTimestamp) > 0) {
      lastTimestamp = candidate;
    }
  }
  return {
    type: "tool-group",
    id: firstTool.id,
    tools,
    timestamp: firstTool.timestamp,
    lastTimestamp,
    isActive,
  };
}

function createReasoningGroupEntry(
  entries: Array<Extract<EntryBase, { type: "log" }>>,
  isActive: boolean,
): ReasoningGroupEntryBase {
  const firstEntry = entries[0]!;
  const lastEntry = entries[entries.length - 1]!;
  const endedAt = lastEntry.reasoningEndTimestamp;

  return {
    type: "reasoning-group",
    id: firstEntry.data.id,
    logs: entries.map((entry) => entry.data),
    timestamp: firstEntry.timestamp,
    lastTimestamp: lastEntry.timestamp,
    endedAt,
    isActive: isActive && endedAt === undefined,
  };
}

function isMatchingReasoningEntry(
  entry: EntryBase | undefined,
  reasoningGroupId: string | undefined,
  reasoningEndTimestamp: string | undefined,
): entry is Extract<EntryBase, { type: "log" }> {
  return entry?.type === "log"
    && isReasoningLogEntry(entry.data)
    && entry.reasoningGroupId === reasoningGroupId
    && entry.reasoningEndTimestamp === reasoningEndTimestamp;
}

function isWorkingGroupChild(entry: GroupedEntryBase): entry is WorkingGroupChildEntry {
  return entry.type === "tool-group" || entry.type === "reasoning-group";
}

function createWorkingGroupEntry(
  entries: WorkingGroupChildEntry[],
  nextEntry: GroupedEntryBase | undefined,
  isActive: boolean,
): WorkingGroupEntryBase {
  const firstEntry = entries[0]!;
  let lastTimestamp = firstEntry.lastTimestamp;
  for (const entry of entries) {
    if (compareTranscriptTimestamps(entry.lastTimestamp, lastTimestamp) > 0) {
      lastTimestamp = entry.lastTimestamp;
    }
  }

  return {
    type: "working-group",
    id: firstEntry.id,
    entries,
    timestamp: firstEntry.timestamp,
    lastTimestamp,
    endedAt: nextEntry?.timestamp,
    isActive,
  };
}

function groupMixedWorkingEntries(
  entries: GroupedEntryBase[],
  isActive: boolean,
): GroupedEntryBase[] {
  const groupedEntries: GroupedEntryBase[] = [];

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;

    if (!isWorkingGroupChild(entry)) {
      groupedEntries.push(entry);
      continue;
    }

    const consecutiveChildren: WorkingGroupChildEntry[] = [entry];
    let cursor = index + 1;
    let hasToolGroup = entry.type === "tool-group";
    let hasReasoningGroup = entry.type === "reasoning-group";

    while (cursor < entries.length) {
      const nextEntry = entries[cursor];
      if (!nextEntry || !isWorkingGroupChild(nextEntry)) {
        break;
      }

      consecutiveChildren.push(nextEntry);
      hasToolGroup ||= nextEntry.type === "tool-group";
      hasReasoningGroup ||= nextEntry.type === "reasoning-group";
      cursor += 1;
    }

    const nextEntry = entries[cursor];
    const active = isActive && cursor >= entries.length;
    if (hasToolGroup && hasReasoningGroup) {
      groupedEntries.push(createWorkingGroupEntry(consecutiveChildren, nextEntry, active));
    } else {
      groupedEntries.push(...consecutiveChildren);
    }
    index = cursor - 1;
  }

  return groupedEntries;
}

export function groupConsecutiveEntries(
  sorted: EntryBase[],
  isActive: boolean,
): GroupedEntryBase[] {
  const groupedEntries: GroupedEntryBase[] = [];

  for (let index = 0; index < sorted.length; index += 1) {
    const entry = sorted[index]!;
    if (entry.type === "tool") {
      const consecutiveTools = [entry.data];
      let cursor = index + 1;
      while (cursor < sorted.length && sorted[cursor]?.type === "tool") {
        consecutiveTools.push((sorted[cursor] as Extract<EntryBase, { type: "tool" }>).data);
        cursor += 1;
      }

      groupedEntries.push(createToolGroupEntry(consecutiveTools, isActive && cursor >= sorted.length));
      index = cursor - 1;
      continue;
    }

    if (entry.type === "log" && isReasoningLogEntry(entry.data)) {
      const consecutiveReasoning = [entry];
      let cursor = index + 1;
      while (cursor < sorted.length) {
        const nextEntry = sorted[cursor];
        if (!isMatchingReasoningEntry(
          nextEntry,
          entry.reasoningGroupId,
          entry.reasoningEndTimestamp,
        )) {
          break;
        }
        consecutiveReasoning.push(nextEntry);
        cursor += 1;
      }

      groupedEntries.push(createReasoningGroupEntry(
        consecutiveReasoning,
        isActive,
      ));
      index = cursor - 1;
      continue;
    }

    groupedEntries.push(entry);
  }

  return groupMixedWorkingEntries(groupedEntries, isActive);
}

/**
 * Format a completed reasoning duration using a short label below ten seconds,
 * whole seconds below one minute, and whole minutes from one minute onward.
 */
export function formatThoughtDuration(startTimestamp: string, endTimestamp: string): string {
  const elapsedMilliseconds = Date.parse(endTimestamp) - Date.parse(startTimestamp);
  const elapsedSeconds = Number.isFinite(elapsedMilliseconds)
    ? Math.max(0, Math.floor(elapsedMilliseconds / 1000))
    : 0;

  if (elapsedSeconds < 10) {
    return "a bit";
  }

  if (elapsedSeconds < 60) {
    return `${elapsedSeconds} second${elapsedSeconds === 1 ? "" : "s"}`;
  }

  const elapsedMinutes = Math.max(1, Math.floor(elapsedSeconds / 60));
  return `${elapsedMinutes} minute${elapsedMinutes === 1 ? "" : "s"}`;
}

export function isReasoningLogEntry(logEntry: ConversationLogEntry): boolean {
  return logEntry.details?.["logKind"] === "reasoning";
}


export function hasActiveWorkEntry(entries: DisplayEntry[]): boolean {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (
      entry.type === "tool-group"
      || entry.type === "reasoning-group"
      || entry.type === "working-group"
    ) {
      if (entry.isActive) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Annotate a sorted array of entries with derived render metadata in one pass.
 * Timestamps remain minute-based and include the date for prior local days.
 */
export function annotateDisplayEntries(
  sorted: GroupedEntryBase[],
  todayDateKey: number,
  previousEntry?: DisplayEntry,
): DisplayEntry[] {
  let previousGroupKey = previousEntry ? getEntryGroupKey(previousEntry) : undefined;
  let previousMinuteBucket = previousEntry
    ? getTimestampMinuteBucket(new Date(previousEntry.timestamp))
    : undefined;

  return sorted.map((entry, index) => {
    const date = new Date(entry.timestamp);
    const dateKey = getLocalDateKey(date);
    const groupKey = getEntryGroupKey(entry);
    const minuteBucket = getTimestampMinuteBucket(date);
    const isFirst = previousEntry === undefined && index === 0;

    const displayEntry = {
      ...entry,
      showTimestamp: isFirst || minuteBucket !== previousMinuteBucket,
      showGroupHeader: isFirst || groupKey !== previousGroupKey,
      showDate: dateKey < todayDateKey,
    };
    previousGroupKey = groupKey;
    previousMinuteBucket = minuteBucket;
    return displayEntry;
  });
}

export interface ConversationDisplayCache {
  messages: readonly TranscriptMessage[];
  toolCalls: readonly ToolCallDisplayData[];
  logs: readonly ConversationLogEntry[];
  hasActiveWork: boolean;
  localDayKey: number;
  inputsSorted: boolean;
  displayEntries: DisplayEntry[];
}

function isVisibleConversationMessage(message: TranscriptMessage): boolean {
  return message.role !== "assistant" || isCountedAssistantResponse(message);
}

function isSortedByTimestamp<T extends { timestamp: string }>(
  items: readonly T[],
  startIndex = 0,
): boolean {
  const from = Math.max(1, startIndex);
  for (let index = from; index < items.length; index += 1) {
    if (compareTranscriptTimestamps(items[index - 1]!.timestamp, items[index]!.timestamp) > 0) {
      return false;
    }
  }
  return true;
}

function findFirstDiffIndex<T>(previous: readonly T[], next: readonly T[]): number {
  if (previous === next) {
    return -1;
  }
  const sharedLength = Math.min(previous.length, next.length);
  for (let index = 0; index < sharedLength; index += 1) {
    if (previous[index] !== next[index]) {
      return index;
    }
  }
  return previous.length === next.length ? -1 : sharedLength;
}

function mergeSortedSourceEntries(
  messages: readonly TranscriptMessage[],
  toolCalls: readonly ToolCallDisplayData[],
  logs: readonly ConversationLogEntry[],
  inputsSorted: boolean,
): EntryBase[] {
  const includedLogs: ConversationLogEntry[] = [];
  for (let index = 0; index < logs.length; index += 1) {
    const logEntry = logs[index]!;
    if (shouldIncludeConversationTranscriptLog(logEntry)) {
      includedLogs.push(logEntry);
    }
  }

  if (!inputsSorted) {
    const sourceEntries: EntryBase[] = [];
    for (const msg of messages) {
      sourceEntries.push({ type: "message", data: msg, timestamp: msg.timestamp });
    }
    for (const tool of toolCalls) {
      sourceEntries.push({ type: "tool", data: tool, timestamp: tool.timestamp });
    }
    for (const logEntry of includedLogs) {
      sourceEntries.push({ type: "log", data: logEntry, timestamp: logEntry.timestamp });
    }
    sourceEntries.sort((left, right) => compareTranscriptTimestamps(left.timestamp, right.timestamp));
    return sourceEntries;
  }

  // Linear 3-way merge preserving exact stable tie-breaking: message -> tool -> log.
  const sourceEntries: EntryBase[] = [];
  let mIndex = 0;
  let tIndex = 0;
  let lIndex = 0;

  while (mIndex < messages.length || tIndex < toolCalls.length || lIndex < includedLogs.length) {
    const mTs = mIndex < messages.length ? messages[mIndex]!.timestamp : undefined;
    const tTs = tIndex < toolCalls.length ? toolCalls[tIndex]!.timestamp : undefined;
    const lTs = lIndex < includedLogs.length ? includedLogs[lIndex]!.timestamp : undefined;

    if (
      mTs !== undefined
      && (tTs === undefined || compareTranscriptTimestamps(mTs, tTs) <= 0)
      && (lTs === undefined || compareTranscriptTimestamps(mTs, lTs) <= 0)
    ) {
      const msg = messages[mIndex++]!;
      sourceEntries.push({ type: "message", data: msg, timestamp: msg.timestamp });
    } else if (
      tTs !== undefined
      && (lTs === undefined || compareTranscriptTimestamps(tTs, lTs) <= 0)
    ) {
      const tool = toolCalls[tIndex++]!;
      sourceEntries.push({ type: "tool", data: tool, timestamp: tool.timestamp });
    } else {
      const logEntry = includedLogs[lIndex++]!;
      sourceEntries.push({ type: "log", data: logEntry, timestamp: logEntry.timestamp });
    }
  }

  return sourceEntries;
}

function buildDisplayEntriesSlice(
  messages: readonly TranscriptMessage[],
  toolCalls: readonly ToolCallDisplayData[],
  logs: readonly ConversationLogEntry[],
  hasActiveWork: boolean,
  localDayKey: number,
  inputsSorted: boolean,
  previousEntry?: DisplayEntry,
): DisplayEntry[] {
  const sourceEntries = mergeSortedSourceEntries(messages, toolCalls, logs, inputsSorted);
  const filtered = annotateReasoningBoundaries(sourceEntries).filter((entry) => {
    if (entry.type === "message" && entry.data.role === "assistant") {
      return isCountedAssistantResponse(entry.data);
    }
    if (entry.type === "log" && isReasoningLogEntry(entry.data)) {
      const content = entry.data.details?.["responseContent"];
      return typeof content === "string" && content.length > 0;
    }
    return true;
  });
  const grouped = groupConsecutiveEntries(filtered, hasActiveWork);
  return annotateDisplayEntries(grouped, localDayKey, previousEntry);
}

function minTimestamp(current: string | undefined, candidate: string | undefined): string | undefined {
  if (candidate === undefined) return current;
  if (current === undefined) return candidate;
  return compareTranscriptTimestamps(candidate, current) < 0 ? candidate : current;
}

function findFirstAfterTimestamp<T extends { timestamp: string }>(
  items: readonly T[],
  cutoffTimestamp: string,
): number {
  let index = items.length;
  while (index > 0 && compareTranscriptTimestamps(items[index - 1]!.timestamp, cutoffTimestamp) > 0) {
    index -= 1;
  }
  return index;
}

/**
 * Incrementally derive DisplayEntry[] while preserving exact object references
 * for all immutable entries before the active tail so React.memo skips older rows.
 */
export function buildIncrementalDisplayEntries(
  previous: ConversationDisplayCache | null,
  input: {
    messages: readonly TranscriptMessage[];
    toolCalls: readonly ToolCallDisplayData[];
    logs: readonly ConversationLogEntry[];
    hasActiveWork: boolean;
    localDayKey: number;
  },
): ConversationDisplayCache {
  const { messages, toolCalls, logs, hasActiveWork, localDayKey } = input;

  if (
    previous
    && previous.messages === messages
    && previous.toolCalls === toolCalls
    && previous.logs === logs
    && previous.hasActiveWork === hasActiveWork
    && previous.localDayKey === localDayKey
  ) {
    return previous;
  }

  const fullBuild = (): ConversationDisplayCache => {
    const inputsSorted = isSortedByTimestamp(messages)
      && isSortedByTimestamp(toolCalls)
      && isSortedByTimestamp(logs);
    return {
      messages,
      toolCalls,
      logs,
      hasActiveWork,
      localDayKey,
      inputsSorted,
      displayEntries: buildDisplayEntriesSlice(
        messages,
        toolCalls,
        logs,
        hasActiveWork,
        localDayKey,
        inputsSorted,
      ),
    };
  };

  if (!previous || !previous.inputsSorted || previous.localDayKey !== localDayKey) {
    return fullBuild();
  }

  const mDiff = findFirstDiffIndex(previous.messages, messages);
  const tDiff = findFirstDiffIndex(previous.toolCalls, toolCalls);
  const lDiff = findFirstDiffIndex(previous.logs, logs);

  // Fast path: only hasActiveWork toggled and there is no trailing active work group.
  if (mDiff < 0 && tDiff < 0 && lDiff < 0) {
    const lastEntry = previous.displayEntries[previous.displayEntries.length - 1];
    if (
      !lastEntry
      || (
        lastEntry.type !== "tool-group"
        && lastEntry.type !== "reasoning-group"
        && lastEntry.type !== "working-group"
      )
    ) {
      return {
        ...previous,
        messages,
        toolCalls,
        logs,
        hasActiveWork,
      };
    }
  }

  // Fast path: in-place streaming delta on the final visible message.
  if (
    tDiff < 0
    && lDiff < 0
    && hasActiveWork === previous.hasActiveWork
    && mDiff === messages.length - 1
    && messages.length === previous.messages.length
    && messages.length > 0
  ) {
    const prevMsg = previous.messages[mDiff]!;
    const nextMsg = messages[mDiff]!;
    const lastDisplay = previous.displayEntries[previous.displayEntries.length - 1];
    if (
      lastDisplay?.type === "message"
      && lastDisplay.data === prevMsg
      && prevMsg.id === nextMsg.id
      && prevMsg.role === nextMsg.role
      && prevMsg.timestamp === nextMsg.timestamp
      && isVisibleConversationMessage(prevMsg)
      && isVisibleConversationMessage(nextMsg)
    ) {
      const displayEntries = previous.displayEntries.slice();
      displayEntries[displayEntries.length - 1] = {
        ...lastDisplay,
        data: nextMsg,
      };
      return {
        messages,
        toolCalls,
        logs,
        hasActiveWork,
        localDayKey,
        inputsSorted: true,
        displayEntries,
      };
    }
  }

  // Verify the modified tails remain sorted before attempting a prefix cut.
  if (
    (mDiff >= 0 && !isSortedByTimestamp(messages, mDiff))
    || (tDiff >= 0 && !isSortedByTimestamp(toolCalls, tDiff))
    || (lDiff >= 0 && !isSortedByTimestamp(logs, lDiff))
  ) {
    return fullBuild();
  }

  let changedTimestamp: string | undefined;
  if (mDiff >= 0) {
    changedTimestamp = minTimestamp(changedTimestamp, previous.messages[mDiff]?.timestamp);
    changedTimestamp = minTimestamp(changedTimestamp, messages[mDiff]?.timestamp);
  }
  if (tDiff >= 0) {
    changedTimestamp = minTimestamp(changedTimestamp, previous.toolCalls[tDiff]?.timestamp);
    changedTimestamp = minTimestamp(changedTimestamp, toolCalls[tDiff]?.timestamp);
  }
  if (lDiff >= 0) {
    changedTimestamp = minTimestamp(changedTimestamp, previous.logs[lDiff]?.timestamp);
    changedTimestamp = minTimestamp(changedTimestamp, logs[lDiff]?.timestamp);
  }

  // Find the latest visible message boundary strictly before the changed timestamp
  // whose timestamp does not collide with any other source entry.
  for (let cutDisplayIndex = previous.displayEntries.length - 1; cutDisplayIndex >= 0; cutDisplayIndex -= 1) {
    const candidate = previous.displayEntries[cutDisplayIndex]!;
    if (candidate.type !== "message") {
      continue;
    }
    const cutTs = candidate.timestamp;
    if (changedTimestamp !== undefined && compareTranscriptTimestamps(cutTs, changedTimestamp) >= 0) {
      continue;
    }

    // Locate candidate message in the sorted messages array (scanning from tail).
    let cutMsgIndex = -1;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index] === candidate.data) {
        cutMsgIndex = index;
        break;
      }
      if (compareTranscriptTimestamps(messages[index]!.timestamp, cutTs) < 0) {
        break;
      }
    }
    if (cutMsgIndex < 0) {
      continue;
    }
    if (
      cutMsgIndex + 1 < messages.length
      && compareTranscriptTimestamps(messages[cutMsgIndex + 1]!.timestamp, cutTs) === 0
    ) {
      continue;
    }

    const cutToolIndex = findFirstAfterTimestamp(toolCalls, cutTs);
    if (
      cutToolIndex > 0
      && compareTranscriptTimestamps(toolCalls[cutToolIndex - 1]!.timestamp, cutTs) === 0
    ) {
      continue;
    }

    const cutLogIndex = findFirstAfterTimestamp(logs, cutTs);
    if (
      cutLogIndex > 0
      && compareTranscriptTimestamps(logs[cutLogIndex - 1]!.timestamp, cutTs) === 0
    ) {
      continue;
    }

    const tailDisplayEntries = buildDisplayEntriesSlice(
      messages.slice(cutMsgIndex + 1),
      toolCalls.slice(cutToolIndex),
      logs.slice(cutLogIndex),
      hasActiveWork,
      localDayKey,
      true,
      candidate,
    );

    const displayEntries = previous.displayEntries.slice(0, cutDisplayIndex + 1);
    for (const entry of tailDisplayEntries) {
      displayEntries.push(entry);
    }

    return {
      messages,
      toolCalls,
      logs,
      hasActiveWork,
      localDayKey,
      inputsSorted: true,
      displayEntries,
    };
  }

  return fullBuild();
}

export function getEntrySpacingClass(entry: DisplayEntry, previousEntry?: DisplayEntry): string {
  if (!previousEntry) {
    return "";
  }

  if (
    entry.type === "tool-group"
    || entry.type === "reasoning-group"
    || entry.type === "working-group"
  ) {
    return "mt-2";
  }

  if (
    previousEntry.type === "tool-group"
    || previousEntry.type === "reasoning-group"
    || previousEntry.type === "working-group"
  ) {
    return "";
  }

  return entry.showTimestamp || entry.showGroupHeader
    ? "mt-[22px]"
    : "mt-3";
}
