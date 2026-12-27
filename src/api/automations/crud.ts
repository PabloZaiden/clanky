import { defineRoutes } from "@/platform/server";
import { z } from "zod";
import {
  AutomationContextSchema, AutomationPackageSchema, AutomationSettingsSchema, ContextAutomationRunSchema, UpdateAutomationRequestSchema,
} from "@/contracts/schemas/automation";
import { contextPackage, listContextAutomations, refreshSources, settings, updateAutomation, validatePackage } from "../../core/automation-catalog";
import { planAutomation, startAutomation } from "../../core/automation-manager";
import { automationTypes } from "../../core/automation-sdk";
import { listAutomations, listAutomationsByWorkspace, loadAutomation } from "../../persistence/automations";
import { workspaceAdministrationOperation, workspaceOperation } from "../workspace-delegation";
import { errorResponse, requireWorkspace } from "../helpers";
import { WorkspaceFilterQuerySchema } from "../route-schemas";
import { validateRequest } from "../validation";
import { authenticated, read, respond, start, withBody } from "./helpers";

const workspace = { ...authenticated, delegation: workspaceOperation("workspace") };
const automation = { ...authenticated, delegation: workspaceOperation("automation") };
const contextRun = { requestSchema: ContextAutomationRunSchema, querySchema: undefined };
const empty = { requestSchema: undefined, querySchema: undefined };
const validationQuery = z.object({ types: z.enum(["steps", "all"]).optional() });

export const crudRoutes = defineRoutes({
  "/api/automations": {
    ...authenticated, delegation: workspaceOperation("automation", { collection: true }),
    partialResults: { header: "X-Clanky-Partial" },
    description: "List discovered automations, optionally by workspace.",
    operations: { GET: {
      requestSchema: undefined,
      querySchema: WorkspaceFilterQuerySchema.extend({ includeChatHistory: z.literal("1").optional() }),
      automation: read,
    } },
    GET(req: Request) {
      const query = new URL(req.url).searchParams;
      const id = query.get("workspaceId");
      const history = query.get("includeChatHistory") === "1";
      return respond(() => id ? listAutomationsByWorkspace(id, history) : listAutomations(history));
    },
  },
  "/api/automations/:id": {
    ...automation, description: "Read a file-backed automation or update its local privacy.",
    operations: {
      GET: { ...empty, automation: read },
      PATCH: { requestSchema: UpdateAutomationRequestSchema, querySchema: undefined, automation: { policy: "write" } },
    },
    GET(_req, ctx) {
      return respond(async () => await loadAutomation(ctx.params["id"]!) ?? errorResponse("automation_not_found", "Automation not found", 404));
    },
    PATCH(req, ctx) {
      return withBody(req, UpdateAutomationRequestSchema, body => updateAutomation(ctx.params["id"]!, body));
    },
  },
  "/api/automations/:id/pause": {
    ...automation, description: "Pause future scheduled starts locally.",
    operations: { POST: { ...empty, automation: { policy: "write" } } },
    POST(_req, ctx) { return respond(() => updateAutomation(ctx.params["id"]!, { paused: true })); },
  },
  "/api/automations/:id/resume": {
    ...automation, description: "Resume future scheduled starts.",
    operations: { POST: { ...empty, automation: { policy: "confirm", reason: "Resumes unattended execution." } } },
    POST(_req, ctx) { return respond(() => updateAutomation(ctx.params["id"]!, { paused: false })); },
  },
  "/api/workspaces/:id/automations/settings": {
    ...workspace,
    description: "Read discovery issues or enable scheduled automations from this workspace.",
    operations: {
      GET: { ...empty, automation: read },
      PUT: { delegation: workspaceAdministrationOperation(), requestSchema: AutomationSettingsSchema, querySchema: undefined, automation: {
        policy: "confirm", reason: "Changes trust in current and future workspace automations for unattended runs.",
      } },
    },
    GET(_req, ctx) {
      return respond(async () => {
        const current = await requireWorkspace(ctx.params["id"]!);
        return current instanceof Response ? current : settings(current);
      });
    },
    PUT(req, ctx) {
      return withBody(req, AutomationSettingsSchema, async body => {
        const current = await requireWorkspace(ctx.params["id"]!);
        return current instanceof Response ? current : settings(current, body.enabled);
      });
    },
  },
  "/api/workspaces/:id/automations/refresh": {
    ...workspace, description: "Refresh workspace automation sources in the background.",
    operations: { POST: { ...empty, automation: { policy: "write", completion: "admission" } } },
    POST(_req, ctx) {
      return respond(async () => {
        const current = await requireWorkspace(ctx.params["id"]!);
        if (current instanceof Response) return current;
        refreshSources(current, true);
        return { refreshing: true };
      }, 202);
    },
  },
  "/api/workspaces/:id/automations/context": {
    ...workspace, description: "List automations from a chat's files (including uncommitted changes) or a local or remote-tracking branch ref. For a branch in a multi-repo workspace specify repository.",
    operations: { POST: { requestSchema: AutomationContextSchema, querySchema: undefined, automation: read } },
    POST(req, ctx) {
      return withBody(req, AutomationContextSchema, async body => {
        const current = await requireWorkspace(ctx.params["id"]!);
        return current instanceof Response ? current : listContextAutomations(current, body);
      });
    },
  },
  "/api/workspaces/:id/automations/validate": {
    ...workspace, description: "Validate a package without executing it. Use types=steps for just package declarations or types=all for the standalone SDK and package declarations.",
    operations: { POST: { requestSchema: AutomationPackageSchema, querySchema: validationQuery, automation: read } },
    POST(req, ctx) {
      return withBody(req, AutomationPackageSchema, async body => {
        const current = await requireWorkspace(ctx.params["id"]!);
        if (current instanceof Response) return current;
        const query = validateRequest(validationQuery, Object.fromEntries(new URL(req.url).searchParams));
        if (!query.success) return query.response;
        const config = await validatePackage(current, body, req.signal);
        const typescript = automationTypes(config.definition, query.data.types === "steps");
        return query.data.types ? { typescript } : { ...config, typescript };
      });
    },
  },
  "/api/workspaces/:id/automations/plan": {
    ...workspace, description: "Plan a manual run using a chat's files or a Git branch.",
    operations: { POST: { ...contextRun, automation: read } },
    POST(req, ctx) {
      return withBody(req, ContextAutomationRunSchema, async body => {
        const current = await requireWorkspace(ctx.params["id"]!);
        if (current instanceof Response) return current;
        return planAutomation(await contextPackage(current, body), body);
      });
    },
  },
  "/api/workspaces/:id/automations/run": {
    ...workspace, description: "Manually run from a chat's files or a Git branch without changing schedules. Inspect the returned run ID for completion.",
    operations: { POST: { ...contextRun, automation: start } },
    POST(req, ctx) {
      return withBody(req, ContextAutomationRunSchema, async body => {
        const current = await requireWorkspace(ctx.params["id"]!);
        if (current instanceof Response) return current;
        return startAutomation(await contextPackage(current, body), body);
      }, 202);
    },
  },
});
