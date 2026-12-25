import type { Automation, AutomationRun, AutomationRunStatus } from "./automation";
import type { ChatMetadata, ChatConfig, ChatStatus } from "./chat";
import type { ConversationLogEntry, PersistedMessage } from "./conversation";
import type { ToolCallRecord } from "./tool-call";
import type { StreamDeltaPosition } from "./stream-position";

export interface MessageData extends PersistedMessage {}

export interface MessageDeltaData {
  messageId: string;
  role: MessageData["role"];
  delta: string;
  baseLength: number;
  contentLength: number;
  messageTimestamp: string;
  timestamp: string;
}

/**
 * Tool calls go through states: pending -> running -> completed/failed.
 * The same tool call ID is emitted multiple times as its status changes.
 * Persisted backend `name` values may be coarse categories, so UI rendering
 * should prefer inferring the concrete tool kind from the raw `input` shape.
 */
export interface ToolCallData extends ToolCallRecord {}

export type ChatEvent = (
  | ChatCreatedEvent
  | ChatUpdatedEvent
  | ChatStatusEvent
  | ChatMessageEvent
  | ChatMessageDeltaEvent
  | ChatToolCallEvent
  | ChatLogEvent
  | ChatLogDeltaEvent
  | ChatInterruptedEvent
  | ChatErrorEvent
  | ChatDeletedEvent
  | { type: "chat.trash.changed"; chatId: string; workspaceId?: string; timestamp: string }
  | { type: "chat.stats.changed"; chatId: string; timestamp: string }
) & { streamPosition?: StreamDeltaPosition };

export type AutomationEvent = (
  | AutomationCreatedEvent
  | AutomationUpdatedEvent
  | AutomationDeletedEvent
  | AutomationRunScheduledEvent
  | AutomationRunStartedEvent
  | AutomationRunStatusEvent
  | AutomationRunMessageEvent
  | AutomationRunMessageDeltaEvent
  | AutomationRunToolCallEvent
  | AutomationRunLogEvent
  | AutomationRunLogDeltaEvent
  | AutomationRunSkippedEvent
  | AutomationRunCompletedEvent
  | AutomationRunFailedEvent
  | AutomationRunInterruptedEvent
  | AutomationRunDeletedEvent
  | AutomationRunsPurgedEvent
) & { streamPosition?: StreamDeltaPosition };

export interface ChatCreatedEvent {
  type: "chat.created";
  chatId: string;
  config: ChatConfig;
  timestamp: string;
}

export interface ChatUpdatedEvent {
  type: "chat.updated";
  chatId: string;
  chat: ChatMetadata;
  timestamp: string;
}

export interface ChatStatusEvent {
  type: "chat.status";
  chatId: string;
  scope: ChatConfig["scope"];
  status: ChatStatus;
  revision: number;
  timestamp: string;
}

export interface ChatMessageEvent {
  type: "chat.message";
  chatId: string;
  scope: ChatConfig["scope"];
  message: MessageData;
  removedMessageIds?: string[];
  timestamp: string;
}

export interface ChatMessageDeltaEvent extends MessageDeltaData {
  type: "chat.message.delta";
  chatId: string;
  scope: ChatConfig["scope"];
}

export interface ChatToolCallEvent {
  type: "chat.tool_call";
  chatId: string;
  scope: ChatConfig["scope"];
  tool: ToolCallData;
  timestamp: string;
}

export interface ChatLogEvent {
  type: "chat.log";
  chatId: string;
  scope: ChatConfig["scope"];
  log: ConversationLogEntry;
  timestamp: string;
}

export interface ChatLogDeltaEvent {
  type: "chat.log.delta";
  chatId: string;
  scope: ChatConfig["scope"];
  logId: string;
  level: ConversationLogEntry["level"];
  message: string;
  logKind: string;
  delta: string;
  baseLength: number;
  contentLength: number;
  logTimestamp: string;
  timestamp: string;
}

export interface ChatInterruptedEvent {
  type: "chat.interrupted";
  chatId: string;
  scope: ChatConfig["scope"];
  timestamp: string;
}

export interface ChatErrorEvent {
  type: "chat.error";
  chatId: string;
  scope: ChatConfig["scope"];
  message: string;
  code?: string;
  timestamp: string;
}

export interface ChatDeletedEvent {
  type: "chat.deleted";
  chatId: string;
  workspaceId?: string;
  scope: ChatConfig["scope"];
  timestamp: string;
}

export interface AutomationCreatedEvent {
  type: "automation.created";
  automationId: string;
  automation: Automation;
  timestamp: string;
}

export interface AutomationUpdatedEvent {
  type: "automation.updated";
  automationId: string;
  automation: Automation;
  timestamp: string;
}

export interface AutomationDeletedEvent {
  type: "automation.deleted";
  automationId: string;
  workspaceId: string;
  timestamp: string;
}

export interface AutomationRunScheduledEvent {
  type: "automation.run.scheduled";
  automationId: string;
  automationRunId: string;
  run: AutomationRun;
  timestamp: string;
}

export interface AutomationRunStartedEvent {
  type: "automation.run.started";
  automationId: string;
  automationRunId: string;
  run: AutomationRun;
  timestamp: string;
}

export interface AutomationRunStatusEvent {
  type: "automation.run.status";
  automationId: string;
  automationRunId: string;
  status: AutomationRunStatus;
  timestamp: string;
}

export interface AutomationRunMessageEvent {
  type: "automation.run.message";
  automationId: string;
  automationRunId: string;
  message: MessageData;
  timestamp: string;
}

export interface AutomationRunMessageDeltaEvent extends MessageDeltaData {
  type: "automation.run.message.delta";
  automationId: string;
  automationRunId: string;
}

export interface AutomationRunToolCallEvent {
  type: "automation.run.tool_call";
  automationId: string;
  automationRunId: string;
  tool: ToolCallData;
  timestamp: string;
}

export interface AutomationRunLogEvent {
  type: "automation.run.log";
  automationId: string;
  automationRunId: string;
  log: ConversationLogEntry;
  timestamp: string;
}

export interface AutomationRunLogDeltaEvent {
  type: "automation.run.log.delta";
  automationId: string;
  automationRunId: string;
  logId: string;
  level: ConversationLogEntry["level"];
  message: string;
  logKind: string;
  delta: string;
  baseLength: number;
  contentLength: number;
  logTimestamp: string;
  timestamp: string;
}

export interface AutomationRunSkippedEvent {
  type: "automation.run.skipped";
  automationId: string;
  automationRunId: string;
  reason: string;
  timestamp: string;
}

export interface AutomationRunCompletedEvent {
  type: "automation.run.completed";
  automationId: string;
  automationRunId: string;
  run: AutomationRun;
  timestamp: string;
}

export interface AutomationRunFailedEvent {
  type: "automation.run.failed";
  automationId: string;
  automationRunId: string;
  message: string;
  timestamp: string;
}

export interface AutomationRunInterruptedEvent {
  type: "automation.run.interrupted";
  automationId: string;
  automationRunId: string;
  timestamp: string;
}

export interface AutomationRunDeletedEvent {
  type: "automation.run.deleted";
  automationId: string;
  automationRunId: string;
  timestamp: string;
}

export interface AutomationRunsPurgedEvent {
  type: "automation.runs.purged";
  automationId: string;
  deletedRunIds: string[];
  timestamp: string;
}

export type LogLevel = ConversationLogEntry["level"];

export function createTimestamp(): string {
  return new Date().toISOString();
}
