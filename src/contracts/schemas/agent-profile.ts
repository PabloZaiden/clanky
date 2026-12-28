/**
 * Zod schemas for reusable agent configurations and chat agent profiles.
 */

import { z } from "zod";
import { AutomationToolPolicySchema } from "./automation";
import { CollaborationResourceIdSchema } from "./collaboration";
import { ModelConfigSchema } from "./model";
import { RepositoryNameSchema } from "./repository-group";

export const AGENT_SKILL_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
export const MAX_AGENT_SKILLS = 32;
export const MAX_AGENT_SKILL_FILES = 64;
export const MAX_AGENT_CONTEXT_FILES = 32;

const nonEmptyPath = z.string().trim().min(1).max(16_384)
  .refine((value) => !value.includes("\0"), "Path cannot contain null bytes.");

export const ChatAgentConfigInputSchema = z.object({
  path: nonEmptyPath.optional(),
  automationRunId: CollaborationResourceIdSchema.optional(),
  automationStep: z.string().trim().min(1).max(500).optional(),
}).strict().superRefine((value, ctx) => {
  if (!value.path && !value.automationRunId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Provide either path or automationRunId in agentConfig.",
      path: ["path"],
    });
  }
  if (value.automationStep && !value.automationRunId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "automationStep requires automationRunId.",
      path: ["automationStep"],
    });
  }
});

export const ChatAgentProfileSchema = z.object({
  id: z.string().min(1).max(200).optional(),
  name: z.string().min(1).max(200),
  description: z.string().max(2_000).optional(),
  sourceKind: z.enum(["agent", "automation", "automation_run"]),
  sourcePath: z.string().min(1).max(16_384).optional(),
  automationId: z.string().min(1).max(200).optional(),
  automationRunId: z.string().min(1).max(200).optional(),
  automationStep: z.string().min(1).max(500).optional(),
  tools: AutomationToolPolicySchema.optional(),
  customToolNames: z.array(z.string().min(1).max(128)).optional(),
  skillNames: z.array(z.string().min(1).max(128)).optional(),
  inheritInstructions: z.boolean(),
  inheritSkills: z.boolean(),
}).strict();

export const AgentSkillBundleSchema = z.object({
  name: z.string().regex(AGENT_SKILL_NAME_PATTERN),
  files: z.record(z.string().min(1).max(512), z.string()),
}).strict();

export const AgentSkillInventorySchema = z.object({
  inheritBase: z.boolean(),
  bundles: z.array(AgentSkillBundleSchema).max(MAX_AGENT_SKILLS),
}).strict();

export const AgentContextSectionSchema = z.object({
  label: z.string().min(1).max(500),
  content: z.string(),
}).strict();

const AutomationObjectSchema = z.record(z.string(), z.json());
const AutomationToolSchema = z.object({
  module: z.string().min(1),
  description: z.string().min(1).max(30_000),
  input: AutomationObjectSchema,
  output: AutomationObjectSchema,
}).strict();

export const ChatAgentBundleSchema = z.object({
  prompt: z.string().optional(),
  contextSections: z.array(AgentContextSectionSchema).optional(),
  tools: AutomationToolPolicySchema.optional(),
  customTools: z.record(z.string().min(1).max(128), AutomationToolSchema).optional(),
  files: z.record(z.string().min(1), z.string()).optional(),
  skills: z.array(AgentSkillBundleSchema).max(MAX_AGENT_SKILLS).optional(),
  inheritInstructions: z.boolean(),
  inheritSkills: z.boolean(),
}).strict();

export const DiscoveredAgentConfigSchema = z.object({
  id: z.string().min(1).max(200),
  name: z.string().min(1).max(200),
  description: z.string().max(2_000).optional(),
  path: z.string().min(1).max(16_384),
  kind: z.enum(["agent", "automation"]),
  repository: RepositoryNameSchema.optional(),
  model: ModelConfigSchema.optional(),
  skillNames: z.array(z.string().min(1).max(128)),
  customToolNames: z.array(z.string().min(1).max(128)),
  hasToolPolicy: z.boolean(),
  inheritInstructions: z.boolean(),
  inheritSkills: z.boolean(),
  issue: z.string().optional(),
}).strict();

export const ListWorkspaceAgentsResponseSchema = z.object({
  agents: z.array(DiscoveredAgentConfigSchema),
}).strict();

export type ChatAgentConfigInputDto = z.infer<typeof ChatAgentConfigInputSchema>;
export type ListWorkspaceAgentsResponse = z.infer<typeof ListWorkspaceAgentsResponseSchema>;
