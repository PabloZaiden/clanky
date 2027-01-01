/**
 * Workspace-scoped provider binary version check and update routes.
 */

import { defineRoutes } from "@/platform/server";
import { createLogger } from "@pablozaiden/webapp/server";
import {
  ProviderBinariesStatusQuerySchema,
  ProviderBinariesStatusResponseSchema,
  UpdateProviderBinaryRequestSchema,
  UpdateProviderBinaryResponseSchema,
} from "@/contracts/schemas";
import { providerBinaryService } from "../../core/provider-binaries";
import { workspaceAdministrationOperation } from "../workspace-delegation";
import { domainErrorResponse, requireWorkspace } from "../helpers";
import { parseAndValidate, validateRequest } from "../validation";

const log = createLogger("api:workspaces:provider-binaries");

export const workspaceProviderBinariesRoutes = defineRoutes({
  "/api/workspaces/:id/provider-binaries": {
    delegation: workspaceAdministrationOperation(),
    auth: "user",
    sameOrigin: "mutations",
    description: "Check installed and latest versions of the workspace's configured provider CLI binaries.",
    operations: {
      GET: {
        requestSchema: undefined,
        querySchema: ProviderBinariesStatusQuerySchema,
        responseSchema: ProviderBinariesStatusResponseSchema,
        automation: { policy: "read" },
      },
    },
    async GET(req: Request, ctx): Promise<Response> {
      const workspace = await requireWorkspace(ctx.params["id"]!);
      if (workspace instanceof Response) return workspace;

      const rawQuery: Record<string, string> = {};
      for (const [key, value] of new URL(req.url).searchParams.entries()) {
        rawQuery[key] = value;
      }
      const query = validateRequest(ProviderBinariesStatusQuerySchema, rawQuery);
      if (!query.success) return query.response;

      try {
        const result = await providerBinaryService.getWorkspaceStatus(workspace, {
          refresh: query.data.refresh === "true",
          signal: req.signal,
          userId: ctx.requireUser().id,
        });
        return Response.json(result);
      } catch (error) {
        log.error("Failed to check workspace provider binaries", {
          workspaceId: workspace.id,
          error: String(error),
        });
        return domainErrorResponse(error, {
          policy: "workspaces",
          fallback: {
            error: "provider_binaries_check_failed",
            message: "Failed to check provider binaries.",
            status: 500,
          },
        });
      }
    },
  },

  "/api/workspaces/:id/provider-binaries/update": {
    delegation: workspaceAdministrationOperation(),
    auth: "user",
    sameOrigin: "mutations",
    description: "Update a configured provider CLI binary on the workspace's execution host.",
    requestSchema: UpdateProviderBinaryRequestSchema,
    responseSchema: UpdateProviderBinaryResponseSchema,
    operations: {
      POST: {
        requestSchema: UpdateProviderBinaryRequestSchema,
        querySchema: undefined,
        responseSchema: UpdateProviderBinaryResponseSchema,
        automation: {
          policy: "confirm",
          reason: "Runs the provider CLI update command on the workspace's execution host.",
        },
      },
    },
    async POST(req: Request, ctx): Promise<Response> {
      ctx.server?.timeout(req, 0);
      const workspace = await requireWorkspace(ctx.params["id"]!);
      if (workspace instanceof Response) return workspace;

      const validation = await parseAndValidate(UpdateProviderBinaryRequestSchema, req);
      if (!validation.success) return validation.response;

      try {
        const result = await providerBinaryService.updateWorkspaceBinary(
          workspace,
          validation.data.adapter,
          {
            signal: req.signal,
            userId: ctx.requireUser().id,
          },
        );
        return Response.json(result);
      } catch (error) {
        log.error("Failed to update workspace provider binary", {
          workspaceId: workspace.id,
          adapter: validation.data.adapter,
          error: String(error),
        });
        return domainErrorResponse(error, {
          policy: "workspaces",
          fallback: {
            error: "provider_binary_update_failed",
            message: "Failed to update provider binary.",
            status: 500,
          },
        });
      }
    },
  },
});
