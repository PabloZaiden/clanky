/**
 * Workspace routes for reading and refreshing standalone provider subscription limits.
 */

import { defineRoutes } from "@/platform/server";
import { createLogger } from "@pablozaiden/webapp/server";
import { WorkspaceSubscriptionLimitsResponseSchema } from "@/contracts/schemas/harness-usage";
import { workspaceSubscriptionLimitsService } from "../../core/workspace-subscription-limits";
import { workspaceOperation } from "../workspace-delegation";
import { domainErrorResponse, internalErrorResponse, requireWorkspace } from "../helpers";

const log = createLogger("api:workspaces:subscription-limits");

export const workspaceSubscriptionLimitsRoutes = defineRoutes({
  "/api/workspaces/:id/subscription-limits": {
    delegation: workspaceOperation("workspace"),
    auth: "user",
    sameOrigin: "mutations",
    description: "Read the last standalone subscription limits snapshot cached for a workspace.",
    operations: {
      GET: {
        requestSchema: undefined,
        querySchema: undefined,
        responseSchema: WorkspaceSubscriptionLimitsResponseSchema,
        automation: { policy: "read" },
      },
    },
    async GET(_req: Request, ctx): Promise<Response> {
      const workspace = await requireWorkspace(ctx.params["id"]!);
      if (workspace instanceof Response) return workspace;
      try {
        return Response.json(workspaceSubscriptionLimitsService.getCached(workspace));
      } catch (error) {
        log.error("Failed to read cached workspace subscription limits", {
          workspaceId: workspace.id,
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
        requestSchema: undefined,
        querySchema: undefined,
        responseSchema: WorkspaceSubscriptionLimitsResponseSchema,
        automation: { policy: "read" },
      },
    },
    async POST(_req: Request, ctx): Promise<Response> {
      const workspace = await requireWorkspace(ctx.params["id"]!);
      if (workspace instanceof Response) return workspace;
      try {
        const result = await workspaceSubscriptionLimitsService.refresh(workspace);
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
            adapter: workspace.serverSettings.agent.adapter,
            error: String(error),
          });
        }
        return response;
      }
    },
  },
});
