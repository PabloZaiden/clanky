import { z } from "zod";
import {
  WORKSPACE_SECRET_NAME_MAX_LENGTH,
  WORKSPACE_SECRET_VALUE_MAX_LENGTH,
} from "@/shared/workspace-secrets";

export const WorkspaceSecretNameSchema = z
  .string()
  .trim()
  .min(1, "Enter a secret name.")
  .max(WORKSPACE_SECRET_NAME_MAX_LENGTH, `Secret name must be ${WORKSPACE_SECRET_NAME_MAX_LENGTH} characters or fewer.`);

export const WorkspaceSecretValueInputSchema = z
  .string()
  .min(1, "Enter a secret value.")
  .max(WORKSPACE_SECRET_VALUE_MAX_LENGTH, "Secret value exceeds the maximum allowed length.");

export const CreateWorkspaceSecretRequestSchema = z
  .object({
    name: WorkspaceSecretNameSchema,
    value: WorkspaceSecretValueInputSchema,
  })
  .strict();

export const UpdateWorkspaceSecretRequestSchema = z
  .object({
    name: WorkspaceSecretNameSchema.optional(),
    value: WorkspaceSecretValueInputSchema.optional(),
  })
  .strict()
  .refine((data) => data.name !== undefined || data.value !== undefined, {
    message: "Provide a new name or value.",
  });

export const WorkspaceSecretMetadataSchema = z
  .object({
    id: z.string().min(1),
    workspaceId: z.string().min(1),
    name: z.string().min(1),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
  })
  .strict();

export const WorkspaceSecretsListResponseSchema = z
  .object({
    secrets: z.array(WorkspaceSecretMetadataSchema),
  })
  .strict();

export const WorkspaceSecretValueResponseSchema = z
  .object({
    name: z.string().min(1),
    value: z.string().min(1),
  })
  .strict();

export type CreateWorkspaceSecretRequest = z.infer<typeof CreateWorkspaceSecretRequestSchema>;
export type UpdateWorkspaceSecretRequest = z.infer<typeof UpdateWorkspaceSecretRequestSchema>;
