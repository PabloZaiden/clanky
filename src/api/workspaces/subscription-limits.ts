import { defineRoutes } from "@/platform/server";
import { createLogger } from "@pablozaiden/webapp/server";
import { z } from "zod";
import { WorkspaceSubscriptionLimitsResponseSchema } from "@/contracts/schemas/harness-usage";
import { HARNESS_ADAPTER_IDS, type HarnessAdapter } from "@/shared/settings";
import { workspaceSubscriptionLimitsService } from "../../core/workspace-subscription-limits";
import { workspaceOperation } from "../workspace-delegation";
import { domainErrorResponse, errorResponse, internalErrorResponse, requireWorkspace } from "../helpers";

const log = createLogger("api:workspaces:subscription-limits");

const AdapterQuerySchema = z.object({
  adapter: z.enum(HARNESS_ADAPTER_IDS).optional(),
});

function parseAdapterQuery(req: Request): HarnessAdapter | undefined | Response {
  const raw = new URL(req.url).searchParams.get("adapter");
  if (!raw) return undefined;
  if (!HARNESS_ADAPTER_IDS.includes(raw as HarnessAdapter)) {
    return errorResponse("invalid_adapter", `Unsupported adapter: ${raw}`, 400);
  }
  return raw as HarnessAdapter;
}

export const workspaceSubscriptionLimitsRoutes = defineRoutes({
  "/api/workspaces/:id/subscription-limits": {
    delegation: workspaceOperation("workspace"),
    auth: "user",
    sameOrigin: "mutations",
    description: "Read the last standalone subscription limits snapshot cached for a workspace.",
    operations: {
      GET: {
        querySchema: AdapterQuerySchema,
        responseSchema: WorkspaceSubscriptionLimitsResponseSchema,
        automation: { policy: "read" },
      },
    },
    async GET(req: Request, ctx): Promise<Response> {
      const adapter = parseAdapterQuery(req);
      if (adapter instanceof Response) return adapter;
      const workspace = await requireWorkspace(ctx.params["id"]!);
      if (workspace instanceof Response) return workspace;
      try {
        return Response.json(workspaceSubscriptionLimitsService.getCached(workspace, adapter));
      } catch (error) {
        log.error("Failed to read cached workspace subscription limits", {
          workspaceId: workspace.id,
          adapter,
          error: String(error),
        });
        return internalErrorResponse(error, {
          error: "subscription_limits_failed",
          message: "Failed to read workspace subscription limits",
          status: 500,
        });
      }
    },
  },

  "/api/workspaces/:id/subscription-limits/refresh": {
    delegation: workspaceOperation("workspace"),
    auth: "user",
    sameOrigin: "mutations",
    description: "Query live provider subscription limits for a workspace without starting a chat session.",
    operations: {
      POST: {
        querySchema: AdapterQuerySchema,
        responseSchema: WorkspaceSubscriptionLimitsResponseSchema,
        automation: { policy: "read" },
      },
    },
    async POST(req: Request, ctx): Promise<Response> {
      const adapter = parseAdapterQuery(req);
      if (adapter instanceof Response) return adapter;
      const workspace = await requireWorkspace(ctx.params["id"]!);
      if (workspace instanceof Response) return workspace;
      try {
        const result = await workspaceSubscriptionLimitsService.refresh(workspace, adapter);
        return Response.json(result);
      } catch (error) {
        const response = domainErrorResponse(error, {
          policy: "workspaces",
          fallback: {
            error: "subscription_limits_refresh_failed",
            message: "Failed to refresh workspace subscription limits",
            status: 500,
          },
        });
        if (response.status >= 500) {
          log.error("Failed to refresh workspace subscription limits", {
            workspaceId: workspace.id,
            adapter: adapter ?? workspace.serverSettings.agent.adapter,
            error: String(error),
          });
        }
        return response;
      }
    },
  },
});
