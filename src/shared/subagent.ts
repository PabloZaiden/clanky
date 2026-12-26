import type { ChatStatus } from "./chat";
import type { ChatTranscript } from "./chat-transcript";
import type { HarnessActivity, HarnessConversationBinding } from "./harness-control";
import type { HarnessEvent } from "./harness-events";
import type { ModelConfig } from "./model";
import type { StreamDeltaPosition } from "./stream-position";
import type { TranscriptStreamEvent } from "./transcript-events";

export interface SubagentContext {
  kind: "chat";
  id: string;
}

export const SUBAGENT_CHECKPOINT_BATCH_SIZE = 250;

export interface SubagentChatSummary {
  id: string;
  parentChatId: string;
  name: string;
  status: ChatStatus;
  workspaceId?: string;
  workspaceName?: string;
  executionHostName?: string;
  directory: string;
  model: ModelConfig;
  createdAt: string;
  updatedAt: string;
  lastActivityAt?: string;
}

export interface Subagent {
  id: string;
  chatId?: string;
  workspaceId: string | null;
  binding: HarnessConversationBinding;
  activity: HarnessActivity;
  coverage: "partial" | "complete";
  observation: "connected" | "disconnected" | "unsupported" | "error";
  error?: string;
  unfinishedMessageIds?: string[];
  historyCheckpoint?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SubagentSnapshot {
  subagent: Subagent;
  transcript: ChatTranscript;
}

export interface SubagentList {
  items: Subagent[];
  childChats?: SubagentChatSummary[];
  nextCursor?: string;
}

export interface SubagentCheckpoint {
  activityId: string;
  checkpoint: string;
}

export interface HarnessSubagentHistory {
  checkpoint?: string;
  events: HarnessEvent[];
  processing: boolean;
  nextCursor?: string;
}

export type SubagentEvent =
  | {
      type: "subagent.changed";
      subagentId?: string;
      chatId?: string;
      timestamp: string;
    }
  | {
      type: "subagent.transcript";
      subagentId: string;
      chatId?: string;
      timestamp: string;
      event: TranscriptStreamEvent;
      streamPosition: StreamDeltaPosition;
    };
