import { z } from "zod";
import type { AutomationConfigSnapshot, AutomationState } from "@/shared/automation";
import type { AutomationDefinition, AutomationSource, AutomationTrace } from "@/shared/automation-workflow";
import type { ChatPermissionRequest } from "@/shared/chat";
import { AutomationScheduleSchema, AutomationToolPolicySchema } from "./automation";
import { ExecutionHostBindingSchema } from "./execution-host";
import { ModelConfigSchema } from "./model";
import { RepositoryBasesSchema, RepositoryNameSchema } from "./repository-group";

const text = z.string().min(1);
const object = z.record(z.string(), z.json());

export const AutomationSourceSchema = z.strictObject({
  kind: z.enum(["git", "folder", "chat", "branch"]),
  repository: z.string(),
  folder: z.string(),
  revision: text,
  executionTargetRevision: z.int().nonnegative(),
  chatId: text.optional(),
  chatName: z.string().optional(),
  ref: text.optional(),
  commit: text.optional(),
  dependencies: z.array(z.strictObject({ repository: RepositoryNameSchema, ref: text, commit: text })).optional(),
}) satisfies z.ZodType<AutomationSource>;

const AutomationChatOverlayStorageSchema = z.strictObject({
  prompt: text.optional(),
  contextFiles: z.array(text).optional(),
  contextModule: text.optional(),
  skills: z.array(text).optional(),
  tools: AutomationToolPolicySchema.optional(),
  model: ModelConfigSchema.optional(),
  inheritInstructions: z.boolean().optional(),
  inheritSkills: z.boolean().optional(),
});

export const AutomationDefinitionSchema = z.strictObject({
  id: text,
  name: text,
  description: z.string().optional(),
  repositories: z.array(RepositoryNameSchema).optional(),
  agent: text.optional(),
  contextFiles: z.array(text).optional(),
  contextModule: text.optional(),
  skills: z.array(text).optional(),
  inheritInstructions: z.boolean().optional(),
  inheritSkills: z.boolean().optional(),
  chat: AutomationChatOverlayStorageSchema.optional(),
  customTools: z.record(text, z.strictObject({
    module: text, description: text, input: object, output: object,
  })).optional(),
  model: ModelConfigSchema.optional(),
  input: object.optional(),
  schedule: AutomationScheduleSchema.omit({ nextRunAt: true }).extend({ inputs: object.optional() }).optional(),
  steps: z.array(z.strictObject({
    id: text,
    name: text,
    kind: z.enum(["code", "agent"]),
    module: text.optional(),
    agent: text.optional(),
    prompt: text.optional(),
    contextFiles: z.array(text).optional(),
    contextModule: text.optional(),
    skills: z.array(text).optional(),
    inheritInstructions: z.boolean().optional(),
    inheritSkills: z.boolean().optional(),
    tools: AutomationToolPolicySchema.optional(),
    model: ModelConfigSchema.optional(),
    dependsOn: z.array(text),
    in: z.record(text, text).optional(),
    each: z.strictObject({ from: text, key: text }).optional(),
    input: object.optional(),
    output: object.optional(),
    fingerprint: text,
  })),
}) satisfies z.ZodType<AutomationDefinition>;

export const StoredAutomationSourceSchema = z.strictObject({
  definition: AutomationDefinitionSchema,
  source: AutomationSourceSchema,
  paused: z.boolean(),
  issue: z.string().optional(),
  retired: z.boolean().optional(),
});

export const AutomationConfigSnapshotSchema = z.object({
  name: text,
  workspaceId: text,
  directory: text,
  definition: AutomationDefinitionSchema,
  source: AutomationSourceSchema,
  model: ModelConfigSchema,
  baseBranch: z.string().optional(),
  repositoryBases: RepositoryBasesSchema.optional(),
  useWorktree: z.boolean(),
  schedule: AutomationScheduleSchema.required().optional(),
}) satisfies z.ZodType<AutomationConfigSnapshot>;

export const AutomationStateSchema = z.object({
  id: text,
  status: z.enum(["enabled", "paused", "running", "error"]),
  lastRunAt: text.optional(),
  nextRunAt: text.optional(),
  lastSkippedAt: text.optional(),
  lastError: z.object({ message: z.string(), timestamp: text, code: z.string().optional() }).optional(),
  activeRunId: text.optional(),
}) satisfies z.ZodType<AutomationState>;

export const AutomationRunArtifactLocationSchema = z.strictObject({
  directory: text,
  workspaceDirectory: text,
  executionHost: ExecutionHostBindingSchema,
});

export const AutomationTraceSchema = z.strictObject({
  inputs: object,
  previousRunId: text.optional(),
  requestKey: text.optional(),
  requestDigest: text.optional(),
  stopping: z.boolean().optional(),
  artifactLocation: AutomationRunArtifactLocationSchema.optional(),
  steps: z.array(z.strictObject({
    key: text,
    stepId: text,
    name: text,
    status: z.enum(["waiting", "running", "completed", "failed", "skipped", "interrupted", "unconfirmed", "reused"]),
    startedAt: text.optional(),
    completedAt: text.optional(),
    input: object.optional(),
    output: z.json().optional(),
    submitted: object.optional(),
    chatId: text.optional(),
    error: z.string().optional(),
    reusedFrom: text.optional(),
  })).refine(steps => new Set(steps.map(step => step.key)).size === steps.length, "Duplicate step key"),
}) satisfies z.ZodType<AutomationTrace>;

export const AutomationPermissionSchema = z.object({
  requestId: text,
  sessionId: text,
  permission: z.string(),
  patterns: z.array(z.string()),
  status: z.enum(["pending", "approved", "denied", "cancelled"]),
  createdAt: text,
  resolvedAt: text.optional(),
  decision: z.enum(["allow", "deny"]).optional(),
  error: z.string().optional(),
}) satisfies z.ZodType<ChatPermissionRequest>;
