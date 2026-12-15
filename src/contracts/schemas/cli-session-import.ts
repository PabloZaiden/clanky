/**
 * Zod schemas for discovering and importing external provider CLI sessions.
 */

import { z } from "zod";
import {
  AGENT_PROVIDER_IDS,
  CLI_SESSION_LIST_MAX_LIMIT,
  CLI_SESSION_READ_MAX_LIMIT,
} from "@/shared";
import { HARNESS_ADAPTER_IDS } from "@/shared/harness-events";
import { ExecutionHostKindSchema, ExecutionHostRefSchema } from "./execution-host";
import { ModelConfigSchema } from "./model";
import { ChatRepositoryBasesSchema } from "./repository-group";

const ProviderIdSchema = z.enum(AGENT_PROVIDER_IDS);
const CliSessionIdSchema = z.string().trim().min(1).max(500);
const OptionalDirectorySchema = z.string().trim().min(1).max(16_384).optional();
const OptionalCursorSchema = z.string().trim().min(1).max(2_048).optional();

export const CliSessionSummarySchema = z.object({
  sessionId: CliSessionIdSchema,
  provider: ProviderIdSchema,
  title: z.string().min(1).max(1_000),
  preview: z.string().max(4_000).optional(),
  directory: z.string().max(16_384).optional(),
  createdAt: z.string().datetime().optional(),
  updatedAt: z.string().datetime().optional(),
  model: z.string().max(500).optional(),
  sourceClient: z.string().max(500).optional(),
}).strict();

export const CliSessionTranscriptEntrySchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("message"),
    id: z.string().min(1).max(500),
    role: z.enum(["user", "assistant"]),
    content: z.string(),
    timestamp: z.string().datetime(),
  }).strict(),
  z.object({
    kind: z.literal("tool_call"),
    id: z.string().min(1).max(500),
    name: z.string().min(1).max(500),
    input: z.unknown().optional(),
    output: z.unknown().optional(),
    status: z.enum(["completed", "failed"]),
    timestamp: z.string().datetime(),
  }).strict(),
]);

export const ListCliSessionsQuerySchema = z.object({
  provider: ProviderIdSchema,
  search: z.string().trim().min(1).max(500).optional(),
  directory: OptionalDirectorySchema,
  cursor: OptionalCursorSchema,
  limit: z.coerce.number().int().min(1).max(CLI_SESSION_LIST_MAX_LIMIT).optional(),
}).strict();

export const ListCliSessionsResponseSchema = z.object({
  sessions: z.array(CliSessionSummarySchema),
  nextCursor: z.string().min(1).max(2_048).nullable(),
}).strict();

export const ReadCliSessionResponseSchema = z.object({
  session: CliSessionSummarySchema,
  entries: z.array(CliSessionTranscriptEntrySchema),
  nextCursor: z.string().min(1).max(2_048).nullable(),
  totalEntries: z.number().int().nonnegative().optional(),
}).strict();

export const WorkerCliSessionOperationSchema = z.discriminatedUnion("operation", [
  z.object({
    operation: z.literal("list"),
    provider: ProviderIdSchema,
    search: z.string().trim().min(1).max(500).optional(),
    directory: OptionalDirectorySchema,
    cursor: OptionalCursorSchema,
    limit: z.number().int().min(1).max(CLI_SESSION_LIST_MAX_LIMIT).optional(),
  }).strict(),
  z.object({
    operation: z.literal("read"),
    provider: ProviderIdSchema,
    sessionId: CliSessionIdSchema,
    directory: OptionalDirectorySchema,
    cursor: OptionalCursorSchema,
    limit: z.number().int().min(1).max(CLI_SESSION_READ_MAX_LIMIT).optional(),
  }).strict(),
]);

export const ImportCliSessionRequestSchema = z.object({
  source: z.object({
    hostKind: ExecutionHostKindSchema,
    hostId: z.string().trim().min(1).max(500),
    provider: ProviderIdSchema,
    sessionId: CliSessionIdSchema,
    directory: OptionalDirectorySchema,
  }).strict(),
  workspaceId: z.string().min(1, "workspaceId is required").optional(),
  executionHost: ExecutionHostRefSchema.optional(),
  adapter: z.enum(HARNESS_ADAPTER_IDS).optional(),
  name: z.string().trim().max(100, "name cannot exceed 100 characters").optional(),
  directory: z.string().trim().min(1, "directory is required").optional(),
  model: ModelConfigSchema,
  useWorktree: z.boolean({ error: "useWorktree must be a boolean (true or false)" }).optional(),
  useSelectedBranchForWorktree: z.boolean().optional(),
  useChatNameAsBranch: z.boolean().optional(),
  baseBranch: z.string().min(1, "baseBranch must be non-empty when provided").optional(),
  repositoryBases: ChatRepositoryBasesSchema.optional(),
  isPrivate: z.boolean().optional(),
}).strict().superRefine((value, context) => {
  if (Boolean(value.workspaceId) === Boolean(value.executionHost)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "exactly one of workspaceId or executionHost is required",
    });
    return;
  }

  if (value.executionHost) {
    if (!value.adapter) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "adapter is required when importing into an execution host",
        path: ["adapter"],
      });
    }
    if (!value.directory) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "directory is required when importing into an execution host",
        path: ["directory"],
      });
    }
    if (value.useWorktree !== undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "useWorktree is not supported when importing into an execution host",
        path: ["useWorktree"],
      });
    }
    if (value.useSelectedBranchForWorktree !== undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "useSelectedBranchForWorktree is not supported when importing into an execution host",
        path: ["useSelectedBranchForWorktree"],
      });
    }
    if (value.useChatNameAsBranch !== undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "useChatNameAsBranch is not supported when importing into an execution host",
        path: ["useChatNameAsBranch"],
      });
    }
    if (value.baseBranch !== undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "baseBranch is not supported when importing into an execution host",
        path: ["baseBranch"],
      });
    }
    if (value.repositoryBases !== undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "repositoryBases is not supported when importing into an execution host",
        path: ["repositoryBases"],
      });
    }
    return;
  }

  if (value.adapter !== undefined) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "adapter is only supported when importing into an execution host",
      path: ["adapter"],
    });
  }
  if (value.useWorktree === undefined) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "useWorktree is required and must be a boolean (true or false)",
      path: ["useWorktree"],
    });
  }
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
});

export type ListCliSessionsQuery = z.infer<typeof ListCliSessionsQuerySchema>;
export type ListCliSessionsResponse = z.infer<typeof ListCliSessionsResponseSchema>;
export type ReadCliSessionResponse = z.infer<typeof ReadCliSessionResponseSchema>;
export type ImportCliSessionRequest = z.infer<typeof ImportCliSessionRequestSchema>;
