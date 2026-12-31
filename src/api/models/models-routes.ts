import { defineRoutes } from "@/platform/server";
import { RecentWorkspaceModelResponseSchema } from "@/contracts/schemas";
import { HARNESS_ADAPTER_IDS, type HarnessAdapter } from "@/shared";
import { ModelVariantsQuerySchema, WorkspaceModelsQuerySchema } from "../route-schemas";
import { createLogger } from "@pablozaiden/webapp/server";
import { chatManager } from "../../core/chat-manager";
import {
  getModelVariantsForWorkspace,
  getModelsForWorkspace,
} from "../../core/model-discovery";
import { errorResponse, internalErrorResponse, requireWorkspace } from "../helpers";
import { workspaceOperation } from "../workspace-delegation";

const log = createLogger("api:models");

function parseOptionalAdapter(url: URL): HarnessAdapter | undefined | Response {
  const raw = url.searchParams.get("adapter");
  if (raw === null || raw === "") {
    return undefined;
  }
  if (!HARNESS_ADAPTER_IDS.includes(raw as HarnessAdapter)) {
    return errorResponse("invalid_adapter", `Unsupported adapter: ${raw}`, 400);
  }
  return raw as HarnessAdapter;
}

async function requireModelWorkspace(req: Request) {
  const url = new URL(req.url);
  const workspaceId = url.searchParams.get("workspaceId");
  if (!workspaceId) {
    return errorResponse("missing_workspace_id", "workspaceId query parameter is required");
  }
  const adapter = parseOptionalAdapter(url);
  if (adapter instanceof Response) {
    return adapter;
  }
  const workspace = await requireWorkspace(workspaceId);
  return workspace instanceof Response ? workspace : { workspaceId, workspace, adapter };
}

export const modelsRoutes = defineRoutes({
  "/api/models/variants": {
    delegation: workspaceOperation("workspace"),
    auth: "user",
    sameOrigin: "mutations",
    description: "List available model variants for a workspace.",
    operations: {
      GET: { requestSchema: undefined, querySchema: ModelVariantsQuerySchema, automation: { policy: "read" } },
    },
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

      const adapter = parseOptionalAdapter(url);
      if (adapter instanceof Response) {
        return adapter;
      }

      const workspace = await requireWorkspace(workspaceId);
      if (workspace instanceof Response) {
        return workspace;
      }

      try {
        const variants = await getModelVariantsForWorkspace(workspace, modelID, adapter);
        return Response.json({ variants });
      } catch (error) {
        log.error("Failed to discover model variants", {
          workspaceId,
          modelID,
          adapter,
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
    description: "Get the model from the most recently created chat in a workspace, including chats in Trash.",
    operations: {
      GET: {
        requestSchema: undefined,
        querySchema: WorkspaceModelsQuerySchema,
        responseSchema: RecentWorkspaceModelResponseSchema,
        automation: { policy: "read" },
      },
    },
    async GET(req: Request, _ctx): Promise<Response> {
      const target = await requireModelWorkspace(req);
      if (target instanceof Response) return target;
      const { workspaceId, workspace, adapter } = target;
      const targetAdapter = adapter ?? workspace.serverSettings.agent.adapter;

      try {
        const recent = await chatManager.getMostRecentWorkspaceChatModel(workspaceId, {
          adapter: targetAdapter,
          includeLegacyDefault: targetAdapter === workspace.serverSettings.agent.adapter,
        });
        return Response.json({ recent });
      } catch (error) {
        log.error("Failed to resolve recent workspace chat model", {
          workspaceId,
          adapter: targetAdapter,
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
      GET: { requestSchema: undefined, querySchema: WorkspaceModelsQuerySchema, automation: { policy: "read" } },
    },
    async GET(req: Request, _ctx): Promise<Response> {
      const target = await requireModelWorkspace(req);
      if (target instanceof Response) return target;
      const { workspaceId, workspace, adapter } = target;

      try {
        const models = await getModelsForWorkspace(workspaceId, workspace, adapter);
        return Response.json(models);
      } catch (error) {
        log.error("Failed to discover models", {
          workspaceId,
          adapter,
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
