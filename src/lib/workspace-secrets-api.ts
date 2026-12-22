/**
 * Client API helpers for workspace-scoped saved secrets.
 */

import type {
  CreateWorkspaceSecretRequest,
  UpdateWorkspaceSecretRequest,
} from "@/contracts/schemas/workspace-secrets";
import type {
  WorkspaceSecretMetadata,
  WorkspaceSecretValue,
} from "@/shared/workspace-secrets";
import { apiRequest } from "./api-client";

export interface WorkspaceSecretListResponse {
  secrets: WorkspaceSecretMetadata[];
}

function basePath(workspaceId: string): string {
  return `/api/workspaces/${encodeURIComponent(workspaceId)}/secrets`;
}

function secretPath(workspaceId: string, secretId: string): string {
  return `${basePath(workspaceId)}/${encodeURIComponent(secretId)}`;
}

export async function listWorkspaceSecrets(
  workspaceId: string,
  signal?: AbortSignal,
): Promise<WorkspaceSecretListResponse> {
  return await apiRequest<WorkspaceSecretListResponse>(basePath(workspaceId), {
    signal,
    action: "List workspace secrets",
    fallbackMessage: "Failed to load secrets.",
  });
}

export async function getWorkspaceSecretValue(
  workspaceId: string,
  secretId: string,
  signal?: AbortSignal,
): Promise<WorkspaceSecretValue> {
  return await apiRequest<WorkspaceSecretValue>(`${secretPath(workspaceId, secretId)}/value`, {
    signal,
    cache: "no-store",
    action: "Reveal workspace secret",
    fallbackMessage: "Failed to reveal secret.",
  });
}

export async function createWorkspaceSecret(
  workspaceId: string,
  payload: CreateWorkspaceSecretRequest,
): Promise<WorkspaceSecretMetadata> {
  return await apiRequest<WorkspaceSecretMetadata>(basePath(workspaceId), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    action: "Add workspace secret",
    fallbackMessage: "Failed to add secret.",
  });
}

export async function updateWorkspaceSecret(
  workspaceId: string,
  secretId: string,
  payload: UpdateWorkspaceSecretRequest,
): Promise<WorkspaceSecretMetadata> {
  return await apiRequest<WorkspaceSecretMetadata>(secretPath(workspaceId, secretId), {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    action: "Update workspace secret",
    fallbackMessage: "Failed to update secret.",
  });
}

export async function deleteWorkspaceSecret(
  workspaceId: string,
  secretId: string,
): Promise<void> {
  await apiRequest<{ deleted: true }>(secretPath(workspaceId, secretId), {
    method: "DELETE",
    action: "Delete workspace secret",
    fallbackMessage: "Failed to delete secret.",
  });
}
