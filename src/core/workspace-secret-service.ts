/**
 * Controller service for workspace-scoped saved secrets.
 */

import type {
  CreateWorkspaceSecretRequest,
  UpdateWorkspaceSecretRequest,
} from "@/contracts/schemas/workspace-secrets";
import type {
  ResolvedWorkspaceSecret,
  WorkspaceSecretMetadata,
  WorkspaceSecretValue,
} from "@/shared/workspace-secrets";
import {
  createWorkspaceSecret,
  deleteWorkspaceSecret,
  getWorkspaceSecretById,
  getWorkspaceSecretByName,
  listWorkspaceSecretNames,
  listWorkspaceSecretsMetadata,
  projectWorkspaceSecretMetadata,
  projectWorkspaceSecretValue,
  updateWorkspaceSecret,
} from "@/persistence/workspace-secrets";
import { getWorkspace } from "@/persistence/workspaces";
import { DomainError } from "@/domain/domain-error";
import { requireResourceOwnerUserId } from "@/context/user-context";
import { workspaceSecretEventEmitter } from "./event-emitter";

function isUniqueConstraintError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; errno?: unknown; message?: unknown; cause?: unknown };
  if (
    candidate.code === "SQLITE_CONSTRAINT_UNIQUE"
    || candidate.code === "SQLITE_CONSTRAINT"
    || candidate.code === "23505"
    || candidate.errno === "23505"
  ) {
    return true;
  }
  if (typeof candidate.message === "string") {
    const message = candidate.message;
    if (
      message.includes("UNIQUE constraint failed")
      || message.includes("duplicate key value violates unique constraint")
    ) {
      return true;
    }
  }
  return candidate.cause ? isUniqueConstraintError(candidate.cause) : false;
}

class WorkspaceSecretService {
  private emitChanged(workspaceId: string, secretId: string | undefined, userId: string): void {
    workspaceSecretEventEmitter.emit(
      {
        type: "workspace-secret.changed",
        workspaceId,
        secretId,
        timestamp: new Date().toISOString(),
      },
      { userId },
    );
  }

  async listSecrets(workspaceId: string, ownerUserId?: string): Promise<WorkspaceSecretMetadata[]> {
    const userId = ownerUserId ?? requireResourceOwnerUserId(workspaceId);
    return await listWorkspaceSecretsMetadata(userId, workspaceId);
  }

  async listSecretNames(workspaceId: string, ownerUserId?: string): Promise<string[]> {
    const userId = ownerUserId ?? requireResourceOwnerUserId(workspaceId);
    return await listWorkspaceSecretNames(userId, workspaceId);
  }

  async getSecretValue(
    workspaceId: string,
    secretId: string,
    ownerUserId?: string,
  ): Promise<WorkspaceSecretValue> {
    const userId = ownerUserId ?? requireResourceOwnerUserId(workspaceId);
    const existing = await getWorkspaceSecretById(userId, workspaceId, secretId);
    if (!existing) {
      throw new DomainError("workspace_secret_not_found", "Secret not found.");
    }
    return projectWorkspaceSecretValue(existing);
  }

  async resolveSecretByName(
    workspaceId: string,
    name: string,
    ownerUserId?: string,
  ): Promise<ResolvedWorkspaceSecret | null> {
    const trimmed = name.trim();
    if (!trimmed) return null;
    const userId = ownerUserId ?? requireResourceOwnerUserId(workspaceId);
    return await getWorkspaceSecretByName(userId, workspaceId, trimmed);
  }

  async createSecret(
    workspaceId: string,
    input: CreateWorkspaceSecretRequest,
    ownerUserId?: string,
  ): Promise<WorkspaceSecretMetadata> {
    const userId = ownerUserId ?? requireResourceOwnerUserId(workspaceId);
    const workspace = await getWorkspace(workspaceId);
    if (!workspace) {
      throw new DomainError("workspace_not_found", "Workspace not found.");
    }
    const nowIso = new Date().toISOString();
    try {
      const created = await createWorkspaceSecret({
        id: crypto.randomUUID(),
        workspaceId,
        userId,
        name: input.name,
        value: input.value,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      this.emitChanged(workspaceId, created.id, userId);
      return projectWorkspaceSecretMetadata(created);
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new DomainError(
          "workspace_secret_conflict",
          "A secret with this name already exists in this workspace.",
          { cause: error },
        );
      }
      throw error;
    }
  }

  async updateSecret(
    workspaceId: string,
    secretId: string,
    input: UpdateWorkspaceSecretRequest,
    ownerUserId?: string,
  ): Promise<WorkspaceSecretMetadata> {
    const userId = ownerUserId ?? requireResourceOwnerUserId(workspaceId);
    const existing = await getWorkspaceSecretById(userId, workspaceId, secretId);
    if (!existing) {
      throw new DomainError("workspace_secret_not_found", "Secret not found.");
    }
    const nextName = input.name ?? existing.name;
    const nextValue = input.value ?? existing.value;
    try {
      const updated = await updateWorkspaceSecret({
        userId,
        workspaceId,
        secretId,
        name: nextName,
        value: nextValue,
        updatedAt: new Date().toISOString(),
      });
      if (!updated) {
        throw new DomainError("workspace_secret_not_found", "Secret not found.");
      }
      this.emitChanged(workspaceId, updated.id, userId);
      return projectWorkspaceSecretMetadata(updated);
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new DomainError(
          "workspace_secret_conflict",
          "A secret with this name already exists in this workspace.",
          { cause: error },
        );
      }
      throw error;
    }
  }

  async deleteSecret(workspaceId: string, secretId: string, ownerUserId?: string): Promise<void> {
    const userId = ownerUserId ?? requireResourceOwnerUserId(workspaceId);
    const deleted = await deleteWorkspaceSecret(userId, workspaceId, secretId);
    if (!deleted) {
      throw new DomainError("workspace_secret_not_found", "Secret not found.");
    }
    this.emitChanged(workspaceId, secretId, userId);
  }
}

export const workspaceSecretService = new WorkspaceSecretService();
