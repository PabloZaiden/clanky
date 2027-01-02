/**
 * Zod schemas for chat-related API requests.
 *
 * @module contracts/schemas/chat
 */

import { z } from "zod";
import { DEFAULT_CHAT_INTERRUPT_REASON, HARNESS_ADAPTER_IDS } from "@/shared";
import { ModelConfigSchema } from "./model";
import { EntityNameSchema, MessageAttachmentsSchema } from "./conversation";
import { AgentProviderSchema } from "./workspace";
import { ChatRepositoryBasesSchema, RepositoryNameSchema } from "./repository-group";
import { CollaborationResourceIdSchema } from "./collaboration";
import { ChatAgentConfigInputSchema } from "./agent-profile";

export const ChatAutomationContextSchema = z.union([
  z.strictObject({ runId: CollaborationResourceIdSchema, step: z.string().min(1).optional() }),
  z.strictObject({ folder: z.string().min(1).regex(/^[^/\\]+$/), repository: RepositoryNameSchema.optional() }),
]);

export const ChatDiffFileQuerySchema = z.object({
  path: z.string().min(1).refine((value) => !value.includes("\0"), "Invalid file path."),
  base: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, "Use the comparison base from the change list."),
  repository: RepositoryNameSchema.optional(),
}).strict();

export const CreateChatRequestSchema = z.object({
  automationContext: ChatAutomationContextSchema.optional(),
  agentConfig: ChatAgentConfigInputSchema.optional(),
  name: z.string().trim().max(100, "name cannot exceed 100 characters").optional(),
  workspaceId: z.string().min(1, "workspaceId is required"),
  adapter: z.enum(HARNESS_ADAPTER_IDS).optional(),
  parentChatId: z.string().trim().min(1, "parentChatId must be non-empty when provided").max(500).optional(),
  directory: z.string().trim().min(1, "directory is required").optional(),
  model: ModelConfigSchema.optional(),
  useWorktree: z.boolean({ error: "useWorktree is required and must be a boolean (true or false)" }),
  useSelectedBranchForWorktree: z.boolean().optional(),
  useChatNameAsBranch: z.boolean().optional(),
  startWithPlan: z.boolean().optional(),
  autoContinueOnProviderLimit: z.boolean().optional(),
  baseBranch: z.string().min(1, "baseBranch must be non-empty when provided").optional(),
  repositoryBases: ChatRepositoryBasesSchema.optional(),
  quick: z.boolean().default(false),
}).strict().superRefine((value, ctx) => {
  validateSelectedWorktreeBranch(value, ctx);
  if (!value.model && !value.agentConfig) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "model is required unless agentConfig provides a default model",
      path: ["model"],
    });
  }
});

export function validateSelectedWorktreeBranch(value: {
  useSelectedBranchForWorktree?: boolean;
  useWorktree?: boolean;
  baseBranch?: string;
  useChatNameAsBranch?: boolean;
}, context: z.RefinementCtx): void {
  if (!value.useSelectedBranchForWorktree) {
    return;
  }

  if (!value.useWorktree) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "useSelectedBranchForWorktree requires useWorktree to be true",
      path: ["useWorktree"],
    });
  }
  if (!value.baseBranch?.trim()) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "baseBranch is required when using the selected branch in a worktree",
      path: ["baseBranch"],
    });
  }
  if (value.useChatNameAsBranch) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "useChatNameAsBranch cannot be combined with useSelectedBranchForWorktree",
      path: ["useChatNameAsBranch"],
    });
  }
}

export const CreateExecutionHostChatRequestSchema = z.object({
  agentConfig: ChatAgentConfigInputSchema.optional(),
  name: z.string().trim().max(100, "name cannot exceed 100 characters").optional(),
  parentChatId: z.string().trim().min(1, "parentChatId must be non-empty when provided").max(500).optional(),
  directory: z.string().trim().min(1, "directory is required"),
  adapter: z.enum(HARNESS_ADAPTER_IDS),
  model: ModelConfigSchema.optional(),
  startWithPlan: z.boolean().optional(),
  autoContinueOnProviderLimit: z.boolean().optional(),
}).strict().superRefine((value, ctx) => {
  if (!value.model && !value.agentConfig) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "model is required unless agentConfig provides a default model",
      path: ["model"],
    });
  }
});

export const UpdateChatRequestSchema = z.object({
  name: EntityNameSchema.optional(),
  model: ModelConfigSchema.optional(),
  baseBranch: z.string().optional(),
  useWorktree: z.boolean().optional(),
  isPrivate: z.boolean().optional(),
  autoContinueOnProviderLimit: z.boolean().optional(),
});

export const SendChatMessageRequestSchema = z.object({
  message: z.string().nullable().optional().transform((value) => value ?? null),
  attachments: MessageAttachmentsSchema.default([]),
  clientId: z.string().uuid().optional(),
  submissionId: z.string().uuid().optional(),
  draft: z.boolean().optional(),
}).superRefine((value, ctx) => {
  const hasMessage = typeof value.message === "string" && value.message.trim().length > 0;
  const hasAttachments = Array.isArray(value.attachments) && value.attachments.length > 0;

  if (!hasMessage && !hasAttachments) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "message or attachments are required",
      path: ["message"],
    });
  }
});

export const CreateSideChatRequestSchema = z.object({
  name: z.string().trim().max(100, "name cannot exceed 100 characters").optional(),
  model: ModelConfigSchema.optional(),
  message: z.string().nullable().optional().transform((value) => value ?? null),
  attachments: MessageAttachmentsSchema.default([]),
  clientId: z.string().uuid().optional(),
  submissionId: z.string().uuid().optional(),
}).strict().superRefine((value, ctx) => {
  const hasMessage = typeof value.message === "string" && value.message.trim().length > 0;
  const hasAttachments = Array.isArray(value.attachments) && value.attachments.length > 0;
  if (!hasMessage && !hasAttachments) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "message or attachments are required",
      path: ["message"],
    });
  }
});

export const InterruptChatRequestSchema = z.object({
  reason: z.string().trim().min(1, "reason is required").default(DEFAULT_CHAT_INTERRUPT_REASON),
});

export const ReplyToChatPermissionRequestSchema = z.object({
  decision: z.enum(["allow", "deny"]),
});

export const ReconnectChatRequestSchema = z.object({}).strict().default({});

export const RecoverChatProviderLimitRequestSchema = z.object({
  action: z.enum(["continue", "schedule", "cancel"]),
}).strict();

export const DiscoverExecutionHostProvidersRequestSchema = z.object({}).strict();

export const DiscoverExecutionHostModelsRequestSchema = z.object({
  providerID: AgentProviderSchema,
  directory: z.string().trim().min(1, "directory is required"),
});
