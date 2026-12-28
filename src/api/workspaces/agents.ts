/**
 * Workspace-scoped reusable agent configuration discovery routes.
 */

import { defineRoutes } from "@/platform/server";
import { ListWorkspaceAgentsResponseSchema } from "@/contracts/schemas/agent-profile";
import { discoverWorkspaceAgents } from "@/core/agent-profile-loader";
import { requireWorkspace } from "../helpers";
import { workspaceOperation } from "../workspace-delegation";
import { createWorkspaceErrorMapper } from "./request-errors";

const mapAgentError = createWorkspaceErrorMapper("api:workspace-agents", "Workspace agent", {
  invalid_agent_config: 400,
});

export const workspaceAgentsRoutes = defineRoutes({
  "/api/workspaces/:id/agents": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Discover reusable agent configurations (.clanky/agents/*) and compatible automations (.clanky/automations/*) in a workspace.",
    tags: ["workspaces", "agents"],
    operations: {
      GET: {
        description: "List autodiscovered reusable agent configurations and interactive-compatible automations in the workspace.",
        delegation: workspaceOperation("workspace"),
        responseSchema: ListWorkspaceAgentsResponseSchema,
        automation: { policy: "read" },
      },
    },
    async GET(_req, ctx): Promise<Response> {
      const workspaceId = ctx.params["id"]!;
      const ws = await requireWorkspace(workspaceId);
      if (ws instanceof Response) return ws;
      try {
        const agents = await discoverWorkspaceAgents(ws);
        return Response.json({ agents });
      } catch (error) {
        return mapAgentError(error, "list_workspace_agents_failed", "Failed to discover workspace agent configurations.", {
          action: "list",
          workspaceId,
        });
      }
    },
  },
});
