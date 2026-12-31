/**
 * Session-lifetime observation and control contracts for owned harness work.
 */

import type { SessionInfo } from "./conversation";
import type { HarnessNativeReferences } from "./harness-events";
import type { PromptInput } from "./harness-input";
import type { ExecutionHostBinding } from "./execution-host";
import type { HarnessQuestionRequest } from "./harness-questions";
import type { HarnessUsageSnapshot } from "./harness-usage";
import type { MessageAttachment } from "./message-attachments";
import type { ChatProviderLimit } from "./provider-limit";
import type { HarnessDiagnostic } from "./harness-diagnostics";

export type HarnessQuestionPolicy = "interactive" | "unattended";

/** Bounds a single native inventory, not the paginated archive of saved transcripts. */
export const MAX_NATIVE_ACTIVITIES = 10_000;

/** Bounds durable per-chat accepted submission receipts for idempotency and draft reconciliation. */
export const MAX_ACCEPTED_SUBMISSION_IDS = 200;

export function retainAcceptedSubmissionIds(
  existing: readonly string[] | undefined,
  added: readonly (string | undefined)[] | undefined,
): string[] | undefined {
  if (!added || added.length === 0) {
    return existing ? [...existing] : undefined;
  }
  const next = existing ? [...existing] : [];
  let changed = false;
  for (const id of added) {
    if (!id) continue;
    const index = next.indexOf(id);
    if (index !== -1) {
      next.splice(index, 1);
    }
    next.push(id);
    changed = true;
  }
  if (!changed) {
    return existing ? [...existing] : undefined;
  }
  return next.length > MAX_ACCEPTED_SUBMISSION_IDS
    ? next.slice(next.length - MAX_ACCEPTED_SUBMISSION_IDS)
    : next;
}

export interface HarnessConversationBinding {
  adapter: HarnessNativeReferences["adapter"];
  nativeId: string;
  ownerId: string;
  contextId: string;
  directory: string;
  executionHost?: ExecutionHostBinding;
  questionPolicy?: HarnessQuestionPolicy;
  secretFiles?: 1;
  controlTools?: boolean;
  controlChatId?: string;
  /** HTML tools were registered when this native thread was created. */
  htmlArtifacts?: 1;
}

export interface HarnessHistoryRecovery {
  id: string;
  executionHost: ExecutionHostBinding;
  directory: string;
  exportDirectory: string;
  transcriptPath: string;
  createdAt: string;
  expiresAt: string;
  status: "exporting" | "pending" | "cleaning" | "complete";
  previousSession?: SessionInfo;
}

export interface HarnessCapabilities {
  adapter: HarnessNativeReferences["adapter"];
  experimental: boolean;
  steering: "unsupported" | "active-session" | "expected-turn";
  activity: "unavailable" | "partial" | "native";
  stopScopes: readonly ("child-execution" | "command")[];
  questionPolicy?: "session";
  clankyControlTools?: boolean;
  secretFiles?: 1;
  history?: "completed";
  subagentHistory?: "completed";
  subagentCheckpoints?: 1;
  usage?: "tokens";
  subscriptionLimits?: 1;
  remoteContinuity?: 1;
  customInstructions?: 1;
  sessionFork?: 1;
}

export interface HarnessActivity {
  id: string;
  parentId?: string;
  spawningToolCallId?: string;
  kind: "subagent" | "process" | "external";
  description: string;
  status: "queued" | "running" | "waiting" | "idle" | "stopping" | "stopped" | "completed" | "failed" | "unknown";
  ownership: "owned" | "unverified";
  workspaceWrites: "possible" | "none" | "unknown";
  /** Confirmed unloaded historical descendant with no live work (e.g. Codex `notLoaded` threads). */
  historical?: true;
  native: HarnessNativeReferences;
  requestedModel?: string;
  effectiveModel?: string;
  lastActivity?: string;
}

export function isHarnessActivitySettled(entry: Pick<HarnessActivity, "status" | "historical">): boolean {
  if (entry.historical === true) return true;
  return entry.status === "stopped"
    || entry.status === "completed"
    || entry.status === "failed"
    || entry.status === "idle";
}

export type HarnessActivitySnapshot =
  | {
      observation: "available";
      coverage: "partial" | "native";
      observedAt: string;
      principalProcessing: boolean;
      activities: HarnessActivity[];
    }
  | {
      observation: "unavailable";
      reason: "unsupported" | "disconnected" | "gap";
    };

export interface HarnessSteerRequest {
  inputId: string;
  clientId?: string;
  prompt: PromptInput;
  expectedTurnId?: string;
}

export type HarnessInputAdmission =
  | {
      status: "accepted" | "delivered";
      inputId: string;
      nativeTurnId?: string;
    } & (
      | { nativeMessageId: string; nativeClientInputId?: string }
      | { nativeMessageId?: string; nativeClientInputId: string }
    )
  | { status: "rejected"; inputId: string; code: "not-running" | "turn-changed" | "unsupported" }
  | { status: "unknown"; inputId: string };

export interface HarnessInputRecoveryRequest {
  inputId: string;
  nativeMessageId?: string;
  nativeClientInputId?: string;
  nativeTurnId?: string;
}

export interface HarnessInputReceipt {
  conversation: HarnessConversationBinding;
  admission: HarnessInputAdmission;
  submittedAt: string;
}

export interface DeferredQueuedChatMessage {
  id: string;
  content: string;
  attachments?: MessageAttachment[];
  createdAt: string;
  clientId?: string;
  submissionId?: string;
}

export interface HarnessDeferredTurn {
  nativeId: string;
  message: {
    id: string;
    role: "user";
    content: string;
    attachments?: MessageAttachment[];
    timestamp: string;
    submissionIds?: string[];
  };
  requeueOnLimit?: DeferredQueuedChatMessage[];
  restoreStatusOnLimit?: "done";
  restoreCompletedAtOnLimit?: string;
}

export interface HarnessConversationState {
  lastFailure?: HarnessDiagnostic;
  providerLimit?: ChatProviderLimit;
  deferredTurn?: HarnessDeferredTurn;
  capabilities?: HarnessCapabilities;
  remoteExecutionLost?: true;
  remoteExecutionReleased?: true;
  activeTurnAttachmentBytes?: number;
  unfinishedMessages?: { nativeId: string; messageIds: string[]; completedTurnMessageIds?: string[] };
  nativeHistoryRecovery?: HarnessConversationBinding;
  activity?: HarnessActivitySnapshot;
  cleanup?: HarnessCleanupResult;
  gitSafety?: HarnessGitSafety;
  gitOutcome?: { status: "pending" | "succeeded" | "failed"; observedAt: string };
  historyRecovery?: HarnessHistoryRecovery;
  historyRecoveryCleanup?: HarnessHistoryRecovery[];
  inputs?: HarnessInputReceipt[];
  acceptedSubmissionIds?: string[];
  integrity?: "invalid";
  questions?: HarnessQuestionRequest[];
}

export type HarnessGitSafety =
  | { status: "safe"; observedAt: string }
  | { status: "blocked"; reason: "active-writers" | "unavailable"; activityIds: string[] };

export type HarnessActivityStopResult =
  | { status: "stopped"; activityId: string }
  | { status: "stopping" | "unknown"; activityId: string };

export type HarnessCleanupResult =
  | { status: "settled"; observedAt: string }
  | { status: "pending"; activityIds: string[] }
  | { status: "unavailable"; reason: "unsupported" | "disconnected" | "gap" };

export interface HarnessUsageReadOptions {
  forceRefreshLimits?: boolean;
}

export interface HarnessControl {
  readonly capabilities: HarnessCapabilities;
  getUsage?(sessionId: string, options?: HarnessUsageReadOptions): Promise<HarnessUsageSnapshot>;
  getActivity(sessionId: string, options?: { principalOnly?: boolean }): Promise<HarnessActivitySnapshot>;
  stopActivity(sessionId: string, activityId: string): Promise<HarnessActivityStopResult>;
  /** Unsupported/model-validation errors are pre-admission; uncertain RPC outcomes return unknown. */
  steer(sessionId: string, request: HarnessSteerRequest): Promise<HarnessInputAdmission>;
  reconcileInput(sessionId: string, request: HarnessInputRecoveryRequest): Promise<HarnessInputAdmission>;
  settleOwnedWork(sessionId: string): Promise<HarnessCleanupResult>;
}
