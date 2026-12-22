/**
 * Workspace-scoped saved secret management routes.
 *
 * Listing and mutation endpoints return secret metadata only (id, name,
 * timestamps) and never include values. Reading a specific secret's value uses
 * the dedicated GET /api/workspaces/:id/secrets/:secretId/value endpoint.
 */

import { defineRoutes } from "@/platform/server";
import { createLogger } from "@pablozaiden/webapp/server";
import {
  CreateWorkspaceSecretRequestSchema,
  UpdateWorkspaceSecretRequestSchema,
  WorkspaceSecretMetadataSchema,
  WorkspaceSecretsListResponseSchema,
  WorkspaceSecretValueResponseSchema,
} from "@/contracts/schemas/workspace-secrets";
import { workspaceSecretService } from "@/core/workspace-secret-service";
import { isDomainError } from "@/domain/domain-error";
import {
  domainErrorResponse,
  errorResponse,
  requireWorkspace,
} from "../helpers";
import { parseAndValidate } from "../validation";
import { workspaceAdministrationOperation, workspaceOperation } from "../workspace-delegation";

const log = createLogger("api:workspace-secrets");

function mapSecretError(
  error: unknown,
  fallbackError: string,
  fallbackMessage: string,
  context?: { workspaceId?: string; secretId?: string; action?: string },
): Response {
  if (isDomainError(error)) {
    const statusByCode: Record<string, number> = {
      workspace_secret_not_found: 404,
      workspace_secret_conflict: 409,
    };
    const status = statusByCode[error.code];
    if (status !== undefined) {
      log.warn("Workspace secret request failed", {
        ...context,
        code: error.code,
        status,
        message: error.message,
      });
      return errorResponse(error.code, error.message, status);
    }
  }
  log.error("Workspace secret request failed unexpectedly", {
    ...context,
    fallbackError,
    error: error instanceof Error ? error.message : String(error),
  });
  return domainErrorResponse(error, {
    policy: "workspaces",
    fallback: {
      error: fallbackError,
      message: fallbackMessage,
      status: 500,
    },
  });
}

export const workspaceSecretsRoutes = defineRoutes({
  "/api/workspaces/:id/secrets": {
    auth: "user",
    sameOrigin: "mutations",
    description: "List or create workspace-scoped saved secrets. Listing returns names and metadata only (never values); use GET /api/workspaces/:id/secrets/:secretId/value to read a saved secret's value.",
    tags: ["workspaces", "secrets"],
    operations: {
      GET: {
        description: "List workspace saved secrets with names and metadata only (never values). Use GET /api/workspaces/:id/secrets/:secretId/value to read a specific secret's value.",
        delegation: workspaceOperation("workspace"),
        responseSchema: WorkspaceSecretsListResponseSchema,
        automation: { policy: "read" },
      },
      POST: {
        description: "Create a workspace saved secret with a unique name and value (single-line or multiline). Returns secret metadata without the value.",
        delegation: workspaceAdministrationOperation("workspace"),
        requestSchema: CreateWorkspaceSecretRequestSchema,
        responseSchema: WorkspaceSecretMetadataSchema,
        automation: { policy: "confirm", reason: "Creates a saved secret in the workspace." },
      },
    },
    async GET(_req, ctx): Promise<Response> {
      const workspaceId = ctx.params["id"]!;
      const ws = await requireWorkspace(workspaceId);
      if (ws instanceof Response) return ws;
      try {
        const secrets = await workspaceSecretService.listSecrets(workspaceId);
        return Response.json({ secrets });
      } catch (error) {
        return mapSecretError(error, "list_workspace_secrets_failed", "Failed to list workspace secrets.", {
          action: "list",
          workspaceId,
        });
      }
    },
    async POST(req, ctx): Promise<Response> {
      const workspaceId = ctx.params["id"]!;
      const ws = await requireWorkspace(workspaceId);
      if (ws instanceof Response) return ws;
      const parsed = await parseAndValidate(CreateWorkspaceSecretRequestSchema, req);
      if (!parsed.success) return parsed.response;
      try {
        const secret = await workspaceSecretService.createSecret(workspaceId, parsed.data);
        return Response.json(secret, { status: 201 });
      } catch (error) {
        return mapSecretError(error, "create_workspace_secret_failed", "Failed to create workspace secret.", {
          action: "create",
          workspaceId,
        });
      }
    },
  },

  "/api/workspaces/:id/secrets/:secretId": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Update or delete a workspace saved secret. Responses never include the secret value; use GET /api/workspaces/:id/secrets/:secretId/value to read it.",
    tags: ["workspaces", "secrets"],
    operations: {
      PATCH: {
        description: "Rename or update the value of a workspace saved secret. Returns updated metadata without the value.",
        delegation: workspaceAdministrationOperation("workspace"),
        requestSchema: UpdateWorkspaceSecretRequestSchema,
        responseSchema: WorkspaceSecretMetadataSchema,
        automation: { policy: "confirm", reason: "Updates a saved secret in the workspace." },
      },
      DELETE: {
        description: "Delete a saved secret from the workspace.",
        delegation: workspaceAdministrationOperation("workspace"),
        automation: { policy: "confirm", reason: "Deletes a saved secret from the workspace." },
      },
    },
    async PATCH(req, ctx): Promise<Response> {
      const workspaceId = ctx.params["id"]!;
      const secretId = ctx.params["secretId"]!;
      const ws = await requireWorkspace(workspaceId);
      if (ws instanceof Response) return ws;
      const parsed = await parseAndValidate(UpdateWorkspaceSecretRequestSchema, req);
      if (!parsed.success) return parsed.response;
      try {
        const secret = await workspaceSecretService.updateSecret(workspaceId, secretId, parsed.data);
        return Response.json(secret);
      } catch (error) {
        return mapSecretError(error, "update_workspace_secret_failed", "Failed to update workspace secret.", {
          action: "update",
          workspaceId,
          secretId,
        });
      }
    },
    async DELETE(_req, ctx): Promise<Response> {
      const workspaceId = ctx.params["id"]!;
      const secretId = ctx.params["secretId"]!;
      const ws = await requireWorkspace(workspaceId);
      if (ws instanceof Response) return ws;
      try {
        await workspaceSecretService.deleteSecret(workspaceId, secretId);
        return Response.json({ deleted: true });
      } catch (error) {
        return mapSecretError(error, "delete_workspace_secret_failed", "Failed to delete workspace secret.", {
          action: "delete",
          workspaceId,
          secretId,
        });
      }
    },
  },

  "/api/workspaces/:id/secrets/:secretId/value": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Read only the saved value for a single workspace secret. Returns JSON { \"name\", \"value\" }.",
    tags: ["workspaces", "secrets"],
    operations: {
      GET: {
        description: "Read only the saved value for a single workspace secret. Returns JSON { \"name\", \"value\" } inline.",
        delegation: workspaceAdministrationOperation("workspace"),
        requestSchema: undefined,
        querySchema: undefined,
        responseSchema: WorkspaceSecretValueResponseSchema,
        automation: { policy: "read" },
      },
    },
    async GET(_req, ctx): Promise<Response> {
      const workspaceId = ctx.params["id"]!;
      const secretId = ctx.params["secretId"]!;
      const ws = await requireWorkspace(workspaceId);
      if (ws instanceof Response) return ws;
      try {
        const result = await workspaceSecretService.getSecretValue(workspaceId, secretId);
        return Response.json(result, { headers: { "Cache-Control": "no-store" } });
      } catch (error) {
        return mapSecretError(error, "get_workspace_secret_value_failed", "Failed to read workspace secret value.", {
          action: "read_value",
          workspaceId,
          secretId,
        });
      }
    },
  },
});
