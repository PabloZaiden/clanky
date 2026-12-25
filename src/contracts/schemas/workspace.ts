/**
 * Zod schemas for workspace-related API requests.
 *
 * These schemas validate request bodies for workspace CRUD and
 * server settings operations.
 *
 * @module contracts/schemas/workspace
 */

import { z } from "zod";
import {
  AGENT_INSTRUCTIONS_MAX_LENGTH,
  AGENT_INSTRUCTIONS_TOO_LONG_MESSAGE,
  AGENT_PROVIDER_IDS,
  HARNESS_ADAPTER_IDS,
  isAgentSettings,
  WORKSPACE_SCRATCHPAD_MAX_LENGTH,
  WORKSPACE_SCRATCHPAD_TOO_LONG_MESSAGE,
} from "@/shared";
import { ExecutionHostRefSchema } from "./execution-host";
import { RepositoryBasesSchema } from "./repository-group";

/**
 * Agent provider options.
 */
export const AgentProviderSchema = z.enum(AGENT_PROVIDER_IDS);

export const WorkspaceTypeSchema = z.enum(["git", "directory", "multi-git"]);

/**
 * Adapter selection is independent of the execution host.
 */
export const AgentSettingsSchema = z.object({
  adapter: z.enum(HARNESS_ADAPTER_IDS),
  provider: AgentProviderSchema,
}).strict().refine(isAgentSettings, { message: "The provider does not match the native adapter", path: ["provider"] });

/**
 * Schema for workspace server settings.
 *
 * This schema is the single source of truth. The ServerSettings type is inferred from it.
 */
export const ServerSettingsSchema = z.object({
  agent: AgentSettingsSchema,
}).strict();

export const WorkspaceIconCandidateRequestSchema = z.object({
  path: z.string().trim().min(1).max(2048),
}).strict();

export const WorkspaceIconCandidateQuerySchema = z.object({
  path: z.string().min(1).max(2048),
}).strict();

export const WorkspaceIconUrlRequestSchema = z.object({
  url: z.string().trim().min(1).max(2048),
}).strict();

export const WorkspaceIconSelectionRequestSchema = z.union([
  WorkspaceIconCandidateRequestSchema,
  WorkspaceIconUrlRequestSchema,
]);

export const WorkspaceIconMetadataSchema = z.object({
  mimeType: z.enum(["image/svg+xml", "image/x-icon"]),
  updatedAt: z.string().datetime(),
}).strict();

export const WorkspaceIconCandidateSchema = z.object({
  path: z.string().min(1).max(2048),
  name: z.string().min(1).max(255),
  mimeType: z.enum(["image/svg+xml", "image/x-icon", "image/png"]),
}).strict();

export const WorkspaceIconCandidatesResponseSchema = z.object({
  candidates: z.array(WorkspaceIconCandidateSchema),
  truncated: z.boolean(),
}).strict();

export const WorkspaceIconResponseSchema = z.object({
  workspaceIcon: WorkspaceIconMetadataSchema,
}).strict();

/**
 * Schema for CreateWorkspaceRequest - POST /api/workspaces
 *
 * serverSettings selects the adapter/preset independently of the execution host.
 * The CreateWorkspaceRequest type in types/workspace.ts is derived from this schema.
 */
export const CreateWorkspaceRequestSchema = z.object({
  name: z.string().min(1, "name is required"),
  directory: z.string().min(1, "directory is required"),
  serverSettings: ServerSettingsSchema,
  executionHost: ExecutionHostRefSchema.optional(),
  workspaceWorkerEnrollmentId: z.string().trim().min(1).optional(),
  allowClankyContext: z.boolean().optional(),
  allowWorktrees: z.boolean().optional(),
  agentInstructions: z.string()
    .max(AGENT_INSTRUCTIONS_MAX_LENGTH, AGENT_INSTRUCTIONS_TOO_LONG_MESSAGE)
    .optional(),
  includeUserInstructions: z.boolean().optional(),
  workspaceType: WorkspaceTypeSchema.default("git"),
}).refine(
  (value) => [
    Boolean(value.executionHost),
    Boolean(value.workspaceWorkerEnrollmentId),
  ].filter(Boolean).length === 1,
  {
    message: "Exactly one execution host or dedicated worker enrollment is required",
    path: ["executionHost"],
  },
);

export const WorkspaceControllerQuerySchema = z.object({
  controllerId: z.string().min(1).max(2048).optional(),
}).strict();

/**
 * Schema for UpdateWorkspaceRequest - PUT /api/workspaces/:id
 *
 * All fields are optional.
 * The UpdateWorkspaceRequest type in types/workspace.ts is derived from this schema.
 */
export const UpdateWorkspaceRequestSchema = z.object({
  name: z.string().optional(),
  serverSettings: ServerSettingsSchema.optional(),
  executionHost: ExecutionHostRefSchema.optional(),
  isPrivate: z.boolean().optional(),
  archived: z.boolean().optional(),
  allowClankyContext: z.boolean().optional(),
  allowWorktrees: z.boolean().optional(),
  scratchpad: z.string()
    .max(WORKSPACE_SCRATCHPAD_MAX_LENGTH, WORKSPACE_SCRATCHPAD_TOO_LONG_MESSAGE)
    .optional(),
  agentInstructions: z.string()
    .max(AGENT_INSTRUCTIONS_MAX_LENGTH, AGENT_INSTRUCTIONS_TOO_LONG_MESSAGE)
    .optional(),
  includeUserInstructions: z.boolean().optional(),
  repositoryBases: RepositoryBasesSchema.optional(),
});

export const UpdateWorkspacePresentationRequestSchema = z.object({
  name: z.string().trim().min(1).optional(),
  archived: z.boolean().optional(),
}).strict().refine(
  (value) => value.name !== undefined || value.archived !== undefined,
  { message: "Provide a workspace name or archive state." },
);

/**
 * Schema for DeleteWorkspaceRequest - DELETE /api/workspaces/:id
 */
export const DeleteWorkspaceRequestSchema = z.object({
  deleteServerDirectory: z.boolean().optional(),
});

const ProposedConnectionSchema = z.object({
  settings: ServerSettingsSchema,
  executionHost: ExecutionHostRefSchema.optional(),
  workspaceWorkerEnrollmentId: z.string().trim().min(1).optional(),
}).refine(
  (value) => [
    Boolean(value.executionHost),
    Boolean(value.workspaceWorkerEnrollmentId),
  ].filter(Boolean).length === 1,
  {
    message: "Exactly one execution host or dedicated worker enrollment is required",
    path: ["executionHost"],
  },
);

export const TestConnectionRequestSchema = ProposedConnectionSchema.safeExtend({
  directory: z.string().min(1, "directory is required"),
});

export const TestWorkspaceConnectionRequestSchema = z.union([
  z.object({}).strict(),
  ServerSettingsSchema,
  ProposedConnectionSchema.safeExtend({
    directory: TestConnectionRequestSchema.shape.directory.optional().describe("Ignored; the workspace directory is always used."),
  }).strict().describe("Supply exactly one execution host or dedicated worker enrollment."),
]).default({});

// Export inferred types
/**
 * ServerSettings type - inferred from ServerSettingsSchema.
 * This is the single source of truth for server connection configuration.
 */
export type AgentProvider = z.infer<typeof AgentProviderSchema>;
export type AgentSettings = z.infer<typeof AgentSettingsSchema>;
export type ServerSettings = z.infer<typeof ServerSettingsSchema>;

export type CreateWorkspaceRequest = z.infer<typeof CreateWorkspaceRequestSchema>;
export type UpdateWorkspaceRequest = z.infer<typeof UpdateWorkspaceRequestSchema>;
export type DeleteWorkspaceRequest = z.infer<typeof DeleteWorkspaceRequestSchema>;
export type WorkspaceIconCandidateRequest = z.infer<typeof WorkspaceIconCandidateRequestSchema>;
export type WorkspaceIconCandidateQuery = z.infer<typeof WorkspaceIconCandidateQuerySchema>;
export type WorkspaceIconUrlRequest = z.infer<typeof WorkspaceIconUrlRequestSchema>;
export type WorkspaceIconMetadataResponse = z.infer<typeof WorkspaceIconMetadataSchema>;
export type WorkspaceIconCandidate = z.infer<typeof WorkspaceIconCandidateSchema>;
export type WorkspaceIconCandidatesResponse = z.infer<typeof WorkspaceIconCandidatesResponseSchema>;
export type WorkspaceIconResponse = z.infer<typeof WorkspaceIconResponseSchema>;
