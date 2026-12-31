/**
 * Durable ownership identity shared by persistence and harness boundaries.
 */

import { z } from "zod";
import { HarnessDiagnosticSchema } from "./harness-diagnostics";
import { ExecutionHostBindingSchema } from "./execution-host";
import { HARNESS_ADAPTER_IDS } from "@/shared/harness-events";
import { MAX_ACCEPTED_SUBMISSION_IDS, MAX_NATIVE_ACTIVITIES } from "@/shared/harness-control";
import { MAX_QUESTION_ANSWER_LENGTH } from "@/shared/harness-questions";
import { getMessageAttachmentKind, MESSAGE_ATTACHMENT_LIMIT } from "@/shared/message-attachments";
import { MessageAttachmentsSchema } from "./conversation";
import { MAX_PROVIDER_CONTINUATION_ATTEMPTS } from "@/shared/provider-limit";
import { CollaborationActorSchema } from "./collaboration";
import { ModelConfigSchema } from "./model";

export const HarnessConversationBindingSchema = z.object({
  adapter: z.enum(HARNESS_ADAPTER_IDS),
  nativeId: z.string().min(1),
  ownerId: z.string().min(1),
  contextId: z.string().min(1),
  directory: z.string().min(1),
  executionHost: ExecutionHostBindingSchema.optional(),
  questionPolicy: z.enum(["interactive", "unattended"]).optional(),
  secretFiles: z.literal(1).optional(),
  controlTools: z.boolean().optional(),
  controlChatId: z.string().min(1).max(500).optional(),
  htmlArtifacts: z.literal(1).optional(),
});

export const HarnessNativeReferencesSchema = z.object({
  adapter: z.enum(HARNESS_ADAPTER_IDS),
  conversationId: z.string().optional(),
  turnId: z.string().optional(),
  messageId: z.string().optional(),
  activityId: z.string().optional(),
  toolCallId: z.string().optional(),
  commandId: z.string().optional(),
});

export const HarnessQuestionInfoSchema = z.object({
  question: z.string().max(100_000), header: z.string().max(1000),
  options: z.array(z.object({ label: z.string().max(10_000), description: z.string().max(10_000) })).max(1000),
  multiple: z.boolean().optional(), custom: z.boolean().optional(),
  valueType: z.enum(["string", "number", "integer"]).optional(),
  minimum: z.number().optional(), maximum: z.number().optional(),
  required: z.boolean().optional(),
  minLength: z.number().int().nonnegative().optional(), maxLength: z.number().int().nonnegative().optional(),
  minItems: z.number().int().nonnegative().optional(), maxItems: z.number().int().nonnegative().optional(),
});

export const HarnessEventScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("principal"), native: HarnessNativeReferencesSchema.optional() }),
  z.object({ kind: z.literal("child"), activityId: z.string().min(1).max(500), native: HarnessNativeReferencesSchema.optional() }),
  z.object({ kind: z.literal("unknown"), native: HarnessNativeReferencesSchema.optional() }),
]);

export const HarnessActivitySchema = z.object({
  id: z.string().min(1), parentId: z.string().optional(), spawningToolCallId: z.string().optional(),
  kind: z.enum(["subagent", "process", "external"]), description: z.string(),
  status: z.enum(["queued", "running", "waiting", "idle", "stopping", "stopped", "completed", "failed", "unknown"]),
  ownership: z.enum(["owned", "unverified"]), workspaceWrites: z.enum(["possible", "none", "unknown"]),
  historical: z.literal(true).optional(),
  native: HarnessNativeReferencesSchema, requestedModel: z.string().optional(),
  effectiveModel: z.string().optional(), lastActivity: z.string().optional(),
});

const HarnessQuestionStatusSchema = z.enum(["pending", "queued", "submitting", "unconfirmed", "answered", "cancelled", "expired"]);
const PersistedNativeReferencesSchema = HarnessNativeReferencesSchema.extend({ adapter: z.string().min(1) });

export const HarnessQuestionMessageSchema = z.object({
  requestId: z.string(),
  scope: z.discriminatedUnion("kind", [
    HarnessEventScopeSchema.options[0].extend({ native: PersistedNativeReferencesSchema.optional() }),
    HarnessEventScopeSchema.options[1].extend({ native: PersistedNativeReferencesSchema.optional() }),
    HarnessEventScopeSchema.options[2].extend({ native: PersistedNativeReferencesSchema.optional() }),
  ]),
  status: HarnessQuestionStatusSchema,
  imageDelivery: z.literal("file").optional(),
});

export const ReplyToChatQuestionRequestSchema = z.object({
  answers: z.array(z.array(z.string().min(1).max(MAX_QUESTION_ANSWER_LENGTH)).max(100)).min(1).max(100),
  attachments: z.array(MessageAttachmentsSchema).max(100).superRefine((groups, ctx) => {
    const attachments = groups.flat();
    const validation = MessageAttachmentsSchema.safeParse(attachments);
    if (!validation.success) {
      for (const issue of validation.error.issues) {
        ctx.addIssue({ code: "custom", message: issue.message });
      }
    }
    if (attachments.some((attachment) => getMessageAttachmentKind(attachment) !== "image")) {
      ctx.addIssue({ code: "custom", message: "Question answers accept only PNG, JPEG, WebP and GIF images." });
    }
  }).optional(),
  clientId: z.string().uuid().optional(),
  consumedQueuedMessageIds: z.array(z.string().min(1).max(200)).max(100).superRefine((ids, ctx) => {
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({ code: "custom", message: "Consumed queued message IDs must be unique." });
    }
  }).optional(),
}).strict();

const AcceptedInputSchema = z.object({
  status: z.enum(["accepted", "delivered"]),
  inputId: z.string(),
  nativeMessageId: z.string().optional(),
  nativeClientInputId: z.string().optional(),
  nativeTurnId: z.string().optional(),
});
const IdentifiedInputSchema = z.union([
  AcceptedInputSchema.extend({ nativeMessageId: z.string().min(1) }),
  AcceptedInputSchema.extend({ nativeClientInputId: z.string().min(1) }),
]);

const HarnessHistoryRecoverySchema = z.object({
  id: z.string().uuid(),
  executionHost: ExecutionHostBindingSchema,
  directory: z.string().min(1),
  exportDirectory: z.string().min(1),
  transcriptPath: z.string().min(1),
  createdAt: z.string().min(1),
  expiresAt: z.string().min(1),
  status: z.enum(["exporting", "pending", "cleaning", "complete"]),
  previousSession: z.object({
    id: z.string().min(1),
    serverUrl: z.string().optional(),
    binding: HarnessConversationBindingSchema.nullable().optional(),
  }).optional(),
});

export const HarnessConversationStateSchema = z.object({
  lastFailure: HarnessDiagnosticSchema.optional(),
  providerLimit: z.object({
    id: z.string().uuid(),
    kind: z.enum(["quota", "rate_limit", "billing"]),
    retryAt: z.iso.datetime().optional(),
    restoreStatus: z.literal("done").optional(),
    continuation: z.object({
      status: z.enum(["scheduled", "attempting", "paused"]),
      attempts: z.number().int().min(0).max(MAX_PROVIDER_CONTINUATION_ATTEMPTS),
      nextAttemptAt: z.iso.datetime().optional(),
      reason: z.string().optional(),
      conversation: HarnessConversationBindingSchema,
      model: ModelConfigSchema,
      actor: CollaborationActorSchema,
    }).optional(),
  }).optional(),
  deferredTurn: z.object({
    nativeId: z.string().min(1),
    message: z.object({
      id: z.string().min(1),
      role: z.literal("user"),
      content: z.string(),
      attachments: MessageAttachmentsSchema.optional(),
      timestamp: z.string().min(1),
      submissionIds: z.array(z.string().min(1)).optional(),
    }),
    requeueOnLimit: z.array(z.object({
      id: z.string().min(1),
      content: z.string(),
      attachments: MessageAttachmentsSchema.optional(),
      createdAt: z.string().min(1),
      clientId: z.string().min(1).optional(),
      submissionId: z.string().min(1).optional(),
    })).optional(),
    restoreStatusOnLimit: z.literal("done").optional(),
    restoreCompletedAtOnLimit: z.string().min(1).optional(),
  }).optional(),
  remoteExecutionLost: z.literal(true).optional(),
  remoteExecutionReleased: z.literal(true).optional(),
  activeTurnAttachmentBytes: z.number().int().nonnegative().optional(),
  unfinishedMessages: z.object({
    nativeId: z.string().min(1),
    messageIds: z.array(z.string().min(1)).min(1).max(1000),
  }).optional(),
  nativeHistoryRecovery: HarnessConversationBindingSchema.optional(),
  historyRecovery: HarnessHistoryRecoverySchema.optional(),
  historyRecoveryCleanup: z.array(HarnessHistoryRecoverySchema).optional(),
  capabilities: z.object({
    adapter: z.enum(HARNESS_ADAPTER_IDS), experimental: z.boolean(),
    steering: z.enum(["unsupported", "active-session", "expected-turn"]),
    activity: z.enum(["unavailable", "partial", "native"]),
    stopScopes: z.array(z.enum(["child-execution", "command"])),
    questionPolicy: z.literal("session").optional(),
    clankyControlTools: z.boolean().optional(),
    secretFiles: z.literal(1).optional(),
    history: z.literal("completed").optional(),
    subagentHistory: z.literal("completed").optional(),
    subagentCheckpoints: z.literal(1).optional(),
    usage: z.literal("tokens").optional(),
    subscriptionLimits: z.literal(1).optional(),
    remoteContinuity: z.literal(1).optional(),
    customInstructions: z.literal(1).optional(),
    sessionFork: z.literal(1).optional(),
  }).optional(),
  gitSafety: z.union([
    z.object({ status: z.literal("safe"), observedAt: z.string() }),
    z.object({ status: z.literal("blocked"), reason: z.enum(["active-writers", "unavailable"]), activityIds: z.array(z.string()).max(MAX_NATIVE_ACTIVITIES + 1) }),
  ]).optional(),
  gitOutcome: z.object({ status: z.enum(["pending", "succeeded", "failed"]), observedAt: z.string() }).optional(),
  activity: z.union([
    z.object({
      observation: z.literal("available"), coverage: z.enum(["partial", "native"]),
      observedAt: z.string(), principalProcessing: z.boolean(),
      activities: z.array(HarnessActivitySchema).max(MAX_NATIVE_ACTIVITIES),
    }),
    z.object({ observation: z.literal("unavailable"), reason: z.enum(["unsupported", "disconnected", "gap"]) }),
  ]).optional(),
  cleanup: z.union([
    z.object({ status: z.literal("settled"), observedAt: z.string() }),
    z.object({ status: z.literal("pending"), activityIds: z.array(z.string()).max(MAX_NATIVE_ACTIVITIES + 1) }),
    z.object({ status: z.literal("unavailable"), reason: z.enum(["unsupported", "disconnected", "gap"]) }),
  ]).optional(),
  inputs: z.array(z.object({
    conversation: HarnessConversationBindingSchema, submittedAt: z.string(),
    admission: z.union([
      IdentifiedInputSchema,
      z.object({ status: z.literal("rejected"), inputId: z.string(), code: z.enum(["not-running", "turn-changed", "unsupported"]) }),
      z.object({ status: z.literal("unknown"), inputId: z.string() }),
    ]),
  })).max(1000).optional(),
  acceptedSubmissionIds: z.array(z.string().min(1)).max(MAX_ACCEPTED_SUBMISSION_IDS).optional(),
  integrity: z.literal("invalid").optional(),
  questions: z.array(z.object({
    requestId: z.string().min(1).max(500), conversation: HarnessConversationBindingSchema,
    scope: HarnessEventScopeSchema, questions: z.array(HarnessQuestionInfoSchema).min(1).max(100),
    blocking: z.boolean(),
    responseMode: z.enum(["callback", "message"]).optional(),
    secretIdentifier: z.string().min(1).max(128).optional(),
    status: HarnessQuestionStatusSchema,
    createdAt: z.string(), resolvedAt: z.string().optional(),
    answers: z.array(z.array(z.string().max(MAX_QUESTION_ANSWER_LENGTH)).max(100)).max(100).optional(),
    attachmentIds: z.array(z.array(z.string()).max(MESSAGE_ATTACHMENT_LIMIT)).max(100).optional(),
    error: z.string().optional(),
    transcript: z.object({
      questionMessageId: z.string(),
      answerMessageId: z.string(),
      answerTimestamp: z.string().optional(),
    }).optional(),
  })).max(256).optional(),
});
