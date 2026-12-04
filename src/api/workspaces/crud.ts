import { defineRoutes, type RouteContext } from "@/platform/server";
/**
 * CRUD route handlers for workspace entities.
 * Covers list, create, get, update, and delete operations.
 */

import { createLogger } from "@pablozaiden/webapp/server";
import { isDomainError } from "../../domain/domain-error";
import { workspaceManager } from "../../core/workspace-manager";
import { CLANKY_REALTIME_RESOURCES } from "@/shared/realtime";
import { parseAndValidate } from "../validation";
import {
  domainErrorResponse,
  errorResponse,
  internalErrorResponse,
  requireWorkspace,
} from "../helpers";
import {
  omitWorkspaceScratchpad,
  sanitizeWorkspace,
  sanitizeWorkspaceSummary,
  shouldIncludeSensitiveData,
} from "../../lib/sensitive-data";
import { CreateWorkspaceRequestSchema, DeleteWorkspaceRequestSchema, UpdateWorkspaceRequestSchema, type UpdateWorkspaceRequest } from "@/contracts/schemas";
import { UpdateWorkspacePresentationRequestSchema, WorkspaceControllerQuerySchema } from "@/contracts/schemas/workspace";
import type { Workspace } from "@/shared/workspace";
import { SensitiveQuerySchema } from "../route-schemas";
import { workspaceOperation, workspaceAdministrationOperation, workspacePresentationOperation } from "../workspace-delegation";
import { requireResourceOwnerUserId } from "../../context/user-context";

const log = createLogger("api:workspaces");

function mapDeleteWorkspaceError(error: unknown): Response {
  return domainErrorResponse(error, {
    policy: "workspaces",
    fallback: {
      error: "delete_failed",
      message: "Failed to delete workspace",
      status: 500,
    },
  });
}

function logWorkspaceMutationFailure(
  operation: "create" | "update",
  workspaceId: string | undefined,
  error: unknown,
  response: Response,
): void {
  const context = {
    ...(workspaceId ? { workspaceId } : {}),
    status: response.status,
    ...(isDomainError(error) ? { errorCode: error.code } : { error: String(error) }),
  };
  if (response.status >= 500) {
    log.error(`Failed to ${operation} workspace`, context);
  } else {
    log.warn(`Rejected workspace ${operation}`, context);
  }
}

async function updateWorkspace(
  ctx: RouteContext,
  body: UpdateWorkspaceRequest,
  format: (workspace: Workspace) => unknown,
): Promise<Response> {
  const id = ctx.params["id"]!;
  try {
    const currentWorkspace = await requireWorkspace(id);
    if (currentWorkspace instanceof Response) return currentWorkspace;

    const workspace = await workspaceManager.updateWorkspace(id, body);
    if (!workspace) {
      log.debug(`Workspace not found: ${id}`);
      return errorResponse("workspace_not_found", "Workspace not found", 404);
    }

    if (workspace.updatedAt === currentWorkspace.updatedAt) {
      log.info(`Workspace unchanged: ${currentWorkspace.name}`);
    } else {
      ctx.realtime.publishEntityChanged(CLANKY_REALTIME_RESOURCES.workspaces, workspace.id, {
        target: { userId: requireResourceOwnerUserId(workspace.id) },
      });
      log.info(`Updated workspace: ${workspace.name}`);
    }
    return Response.json(format(workspace));
  } catch (error) {
    const response = domainErrorResponse(error, {
      policy: "workspaces",
      fallback: {
        error: "update_failed",
        message: "Failed to update workspace",
        status: 500,
      },
    });
    logWorkspaceMutationFailure("update", id, error, response);
    return response;
  }
}

export const crudRoutes = defineRoutes({
  /**
   * GET /api/workspaces - List all workspaces
   * POST /api/workspaces - Create a new workspace
   */
  "/api/workspaces": {
    auth: "user",
    sameOrigin: "mutations",
    description: "List workspaces or create a workspace.",
    requestSchema: CreateWorkspaceRequestSchema,
    querySchema: SensitiveQuerySchema,
    operations: {
      GET: {
        delegation: workspaceOperation("workspace", { collection: true }),
        partialResults: { header: "X-Clanky-Partial" },
        description: "List public workspace summaries.",
        requestSchema: undefined,
        querySchema: SensitiveQuerySchema,
        automation: { policy: "read", hiddenQuery: ["sensitive"] },
      },
      POST: {
        delegation: workspaceAdministrationOperation("workspace", "workspace-create"),
        description: "Create a workspace on an explicitly selected execution host or dedicated worker enrollment.",
        requestSchema: CreateWorkspaceRequestSchema,
        querySchema: WorkspaceControllerQuerySchema,
        automation: { policy: "confirm", reason: "May prepare repositories or grant Clanky context access." },
      },
    },
    async GET(req: Request, _ctx) {
      log.debug("GET /api/workspaces - Listing all workspaces");
      try {
        const includeSensitive = shouldIncludeSensitiveData(req);
        const workspaces = await workspaceManager.listWorkspaces();
        log.debug("GET /api/workspaces - Retrieved workspaces", { count: workspaces.length });
        const workspaceSummaries = includeSensitive
          ? workspaces.map(omitWorkspaceScratchpad)
          : workspaces.map(sanitizeWorkspaceSummary);
        return Response.json(workspaceSummaries);
      } catch (error) {
        log.error("Failed to list workspaces:", String(error));
        return internalErrorResponse(error, {
          error: "list_failed",
          message: "Failed to list workspaces",
          status: 500,
        });
      }
    },

    async POST(req: Request, ctx) {
      log.debug("POST /api/workspaces - Creating new workspace");
      const result = await parseAndValidate(CreateWorkspaceRequestSchema, req);

      if (!result.success) {
        log.debug("POST /api/workspaces - Validation failed");
        return result.response;
      }

      const body = result.data;

      try {
        const workspace = await workspaceManager.createWorkspace(body);
        ctx.realtime.publishEntityChanged(CLANKY_REALTIME_RESOURCES.workspaces, workspace.id, {
          target: { userId: requireResourceOwnerUserId(workspace.id) },
        });
        log.info(`Created workspace: ${workspace.name} (${workspace.directory})`);
        return Response.json(workspace, { status: 201 });
      } catch (error) {
        const response = domainErrorResponse(error, {
          policy: "workspaces",
          fallback: {
            error: "create_failed",
            message: "Failed to create workspace",
            status: 500,
          },
        });
        logWorkspaceMutationFailure("create", undefined, error, response);
        return response;
      }
    },
  },

  "/api/workspaces/:id/presentation": {
    auth: "user",
    sameOrigin: "mutations",
    delegation: workspacePresentationOperation(),
    description: "Rename, archive, or unarchive a workspace without changing its execution or access settings.",
    requestSchema: UpdateWorkspacePresentationRequestSchema,
    operations: { PUT: { automation: { policy: "write" } } },
    async PUT(req: Request, ctx) {
      const result = await parseAndValidate(UpdateWorkspacePresentationRequestSchema, req);
      if (!result.success) return result.response;
      return await updateWorkspace(ctx, result.data, ({ id, name, archived }) => ({
        id, name, archived: archived === true,
      }));
    },
  },

  /**
   * GET /PUT /DELETE /api/workspaces/:id - Single workspace operations
   */
  "/api/workspaces/:id": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Read, update, or delete a workspace.",
    requestSchema: UpdateWorkspaceRequestSchema,
    querySchema: SensitiveQuerySchema,
    operations: {
      GET: {
        delegation: workspaceOperation("workspace"),
        description: "Read public workspace details and scratchpad.",
        requestSchema: undefined,
        querySchema: SensitiveQuerySchema,
        automation: { policy: "read", hiddenQuery: ["sensitive"] },
      },
      PUT: {
        delegation: { ...workspaceOperation("workspace"), action: "scratchpad" },
        description: "Update workspace details, execution host, adapter, privacy, or scratchpad.",
        requestSchema: UpdateWorkspaceRequestSchema,
        querySchema: SensitiveQuerySchema,
        automation: { policy: "confirm", reason: "May change execution authority or grant Clanky context access.", hiddenQuery: ["sensitive"] },
      },
      DELETE: {
        delegation: workspaceAdministrationOperation(),
        description: "Delete a workspace, its owned container and dedicated worker registration, optionally attempting server directory cleanup. Failed container removal keeps the workspace for retry; directory and registration cleanup failures are returned as warnings.",
        requestSchema: DeleteWorkspaceRequestSchema,
        querySchema: undefined,
        automation: {
          policy: "confirm",
          reason: "Permanently deletes workspace data, removes its managed container and may delete its repository directory.",
          completion: "admission",
        },
      },
    },
    async GET(req: Request, ctx) {
      const id = ctx.params["id"]!;
      log.debug("GET /api/workspaces/:id", { workspaceId: id });
      try {
        const result = await requireWorkspace(id);
        if (result instanceof Response) {
          log.debug("GET /api/workspaces/:id - Workspace not found", { workspaceId: id });
          return result;
        }
        return Response.json(shouldIncludeSensitiveData(req) ? result : sanitizeWorkspace(result));
      } catch (error) {
        log.error("Failed to get workspace:", String(error));
        return internalErrorResponse(error, {
          error: "get_failed",
          message: "Failed to get workspace",
          status: 500,
        });
      }
    },

    async PUT(req: Request, ctx) {
      const id = ctx.params["id"]!;
      log.debug("PUT /api/workspaces/:id", { workspaceId: id });
      const includeSensitive = shouldIncludeSensitiveData(req);
      const result = await parseAndValidate(UpdateWorkspaceRequestSchema, req);

      if (!result.success) {
        log.debug("PUT /api/workspaces/:id - Validation failed", { workspaceId: id });
        return result.response;
      }

      return await updateWorkspace(ctx, result.data, (workspace) =>
        includeSensitive ? workspace : sanitizeWorkspace(workspace));
    },

    async DELETE(req: Request, ctx) {
      const id = ctx.params["id"]!;
      log.debug("DELETE /api/workspaces/:id", { workspaceId: id });
      const validation = await parseAndValidate(DeleteWorkspaceRequestSchema, req, {
        allowEmptyBody: true,
        emptyBodyValue: {},
      });

      if (!validation.success) {
        return validation.response;
      }

      try {
        const ownerUserId = requireResourceOwnerUserId(id);
        const result = await workspaceManager.deleteWorkspace(id, validation.data);
        if (!result.success) {
          log.warn("DELETE /api/workspaces/:id - Failed", {
            workspaceId: id,
            errorCode: result.error.code,
          });
          return domainErrorResponse(result.error, {
            policy: "workspaces",
            fallback: {
              error: "delete_failed",
              message: "Failed to delete workspace",
              status: 500,
            },
          });
        }
        ctx.realtime.publishDeleted(CLANKY_REALTIME_RESOURCES.workspaces, id, { target: { userId: ownerUserId } });
        log.info(`Deleted workspace: ${id}`);
        return Response.json(result);
      } catch (error) {
        log.error("Failed to delete workspace:", String(error));
        return mapDeleteWorkspaceError(error);
      }
    },
  },
});
