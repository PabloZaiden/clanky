/**
 * Shared types for workspace-scoped saved secrets.
 */

export const WORKSPACE_SECRET_NAME_MAX_LENGTH = 128;
export const WORKSPACE_SECRET_VALUE_MAX_LENGTH = 100_000;

export interface WorkspaceSecretMetadata {
  id: string;
  workspaceId: string;
  name: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceSecretValue {
  name: string;
  value: string;
}

export interface ResolvedWorkspaceSecret {
  name: string;
  value: string;
  updatedAt: string;
}
