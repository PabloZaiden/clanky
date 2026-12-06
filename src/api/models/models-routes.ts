import { defineRoutes } from "@/platform/server";
import { RecentWorkspaceModelResponseSchema } from "@/contracts/schemas";
import { ModelVariantsQuerySchema, WorkspaceQuerySchema } from "../route-schemas";
/**
 * Models listing API routes.
 *
 * - GET /api/models/variants - Get available variants for one model
 * - GET /api/models/recent - Get most recently used chat model for a workspace (including Trash)
 * - GET /api/models - Get available AI models for a workspace
 *
 * @module api/models/models-routes
 */

import { createLogger } from "@pablozaiden/webapp/server";
import { chatManager } from "../../core/chat-manager";
import {
  getModelVariantsForWorkspace,
  getModelsForWorkspace,
} from "../../core/model-discovery";
import { errorResponse, internalErrorResponse, requireWorkspace } from "../helpers";
import { workspaceOperation } from "../workspace-delegation";

const log = createLogger("api:models");

/**
 * Models API routes.
 */
export const modelsRoutes = defineRoutes({
  "/api/models/variants": {
    delegation: workspaceOperation("workspace"),
    auth: "user",
    sameOrigin: "mutations",
    description: "List available model variants for a workspace.",
    operations: {
      GET: { requestSchema: undefined, querySchema: ModelVariantsQuerySchema, automation: { policy: "read" } },
    },
    /**
     * GET /api/models/variants - Get lazily discovered variants for one model.
     *
     * Query Parameters:
     * - workspaceId (required): Workspace containing the model
     * - modelID (required): Model ID selected by the client
     * - providerID (optional, ignored): Provider comes from workspace settings
     *
     * @returns Object with variants array
     */
    async GET(req: Request, _ctx): Promise<Response> {
      const url = new URL(req.url);
      const workspaceId = url.searchParams.get("workspaceId");
      const modelID = url.searchParams.get("modelID");

      if (!workspaceId) {
        return errorResponse("missing_workspace_id", "workspaceId query parameter is required");
      }

      if (!modelID) {
        return errorResponse("missing_model_id", "modelID query parameter is required");
      }

      const workspace = await requireWorkspace(workspaceId);
      if (workspace instanceof Response) {
        return workspace;
      }

      try {
        const variants = await getModelVariantsForWorkspace(
          workspaceId,
          modelID,
          workspace,
        );
        return Response.json({ variants });
      } catch (error) {
        log.error("Failed to discover model variants", {
          workspaceId,
          modelID,
          error: String(error),
        });
        return internalErrorResponse(error, {
          error: "model_variants_failed",
          message: "Failed to discover model variants",
          status: 500,
        });
      }
    },
  },

  "/api/models/recent": {
    delegation: workspaceOperation("workspace"),
    auth: "user",
    sameOrigin: "mutations",
    description: "Get the model from the most recently active chat in a workspace, including chats in Trash.",
    operations: {
      GET: {
        requestSchema: undefined,
        querySchema: WorkspaceQuerySchema,
        responseSchema: RecentWorkspaceModelResponseSchema,
        automation: { policy: "read" },
      },
    },
    async GET(req: Request, _ctx): Promise<Response> {
      const url = new URL(req.url);
      const workspaceId = url.searchParams.get("workspaceId");

      if (!workspaceId) {
        return errorResponse("missing_workspace_id", "workspaceId query parameter is required");
      }

      const workspace = await requireWorkspace(workspaceId);
      if (workspace instanceof Response) {
        return workspace;
      }

      try {
        const recent = await chatManager.getMostRecentWorkspaceChatModel(workspaceId);
        return Response.json({ recent });
      } catch (error) {
        log.error("Failed to resolve recent workspace chat model", {
          workspaceId,
          error: String(error),
        });
        return internalErrorResponse(error, {
          error: "recent_model_failed",
          message: "Failed to resolve recent workspace model",
          status: 500,
        });
      }
    },
  },

  "/api/models": {
    delegation: workspaceOperation("workspace"),
    auth: "user",
    sameOrigin: "mutations",
    description: "List available AI models for a workspace.",
    operations: {
      GET: { requestSchema: undefined, querySchema: WorkspaceQuerySchema, automation: { policy: "read" } },
    },
    /**
     * GET /api/models - Get available AI models.
     *
     * Fetches the list of available AI models using provider-aware discovery.
     *
     * Query Parameters:
     * - workspaceId (required): Workspace to query
     *
     * @returns Array of ModelInfo objects with provider and model details
     */
    async GET(req: Request, _ctx): Promise<Response> {
      const url = new URL(req.url);
      const workspaceId = url.searchParams.get("workspaceId");

      if (!workspaceId) {
        return errorResponse("missing_workspace_id", "workspaceId query parameter is required");
      }

      // Get workspace-specific server settings
      const workspace = await requireWorkspace(workspaceId);
      if (workspace instanceof Response) {
        return workspace;
      }

      try {
        const models = await getModelsForWorkspace(workspaceId, workspace);
        return Response.json(models);
      } catch (error) {
        log.error("Failed to discover models", {
          workspaceId,
          error: String(error),
        });
        return internalErrorResponse(error, {
          error: "models_failed",
          message: "Failed to discover models",
          status: 500,
        });
      }
    },
  },
});
