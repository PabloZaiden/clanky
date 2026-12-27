import { defineRoutes } from "@/platform/server";
import { AutomationRunsQuerySchema, DeleteAutomationRunsRequestSchema, RunAutomationRequestSchema } from "@/contracts/schemas/automation";
import { CollectionReadOptionsSchema } from "@/contracts/schemas/resource-read";
import type { AutomationRunStatus } from "@/shared/automation";
import { deleteRun, planAutomation, purgeRuns, startAutomation } from "../../core/automation-manager";
import { automationRunner } from "../../core/automation-runner";
import { listAutomationRuns, loadAutomation, loadAutomationRun, loadAutomationRunSummary } from "../../persistence/automations";
import { readWorkCollection, readWorkCollectionItem } from "../../core/work-read-service";
import { readScope } from "../../client-sdk/collaboration/resource-read";
import { resourcePageResponse, workMetadataResponse } from "../resource-reads";
import { errorResponse, successResponse } from "../helpers";
import { workspaceOperation } from "../workspace-delegation";
import { validateRequest } from "../validation";
import { authenticated, read, respond, start, withBody } from "./helpers";

const automation = { ...authenticated, delegation: workspaceOperation("automation") };
const run = { ...authenticated, delegation: workspaceOperation("automation-run") };
const runRequest = { requestSchema: RunAutomationRequestSchema, querySchema: undefined };
const remove = { policy: "confirm", reason: "Permanently deletes run history and its managed chats." } as const;
const missing = () => errorResponse("automation_run_not_found", "Automation run not found", 404);

export const runsRoutes = defineRoutes({
  "/api/automations/:id/plan": {
    ...automation, description: "Plan a default branch or directory run. For a restart, review changed, unavailable, reuse and execute before supplying planToken.",
    operations: { POST: { ...runRequest, automation: read } },
    POST(req, ctx) { return withBody(req, RunAutomationRequestSchema, body => planAutomation(ctx.params["id"]!, body)); },
  },
  "/api/automations/:id/run": {
    ...automation, description: "Run manually from the default branch or directory. Returns an admission, not the execution outcome.",
    operations: { POST: { ...runRequest, automation: start } },
    POST(req, ctx) { return withBody(req, RunAutomationRequestSchema, body => startAutomation(ctx.params["id"]!, body), 202); },
  },
  "/api/automations/:id/runs": {
    ...authenticated, delegation: workspaceOperation("automation", { collection: true }),
    partialResults: { header: "X-Clanky-Partial" }, description: "List automation runs or purge finished runs.",
    operations: {
      GET: { requestSchema: undefined, querySchema: AutomationRunsQuerySchema.safeExtend(CollectionReadOptionsSchema.omit({ limit: true }).shape), automation: read },
      DELETE: { requestSchema: DeleteAutomationRunsRequestSchema, querySchema: undefined, automation: remove },
    },
    GET(req, ctx) {
      return respond(async () => {
        const automationId = ctx.params["id"]!;
        const url = new URL(req.url);
        const query = Object.fromEntries(url.searchParams);
        const parsed = validateRequest(AutomationRunsQuerySchema, query);
        if (!parsed.success) return parsed.response;
        if (!await loadAutomation(automationId)) return errorResponse("automation_not_found", "Automation not found", 404);
        if (query["view"] === "compact") {
          const options = CollectionReadOptionsSchema.parse(query);
          if (query["section"] === "details" && query["item"]) return readWorkCollectionItem({ resource: "automation_run", automationId, options });
          if (!query["section"] && !query["item"]) return resourcePageResponse(await readWorkCollection({
            resource: "automation_run", automationId, baseOffset: parsed.data.offset, options, scope: readScope(ctx.requireUser().id, url),
          }));
        }
        return listAutomationRuns(automationId, parsed.data);
      });
    },
    DELETE(req, ctx) {
      return withBody(req, DeleteAutomationRunsRequestSchema, async body => {
        const statuses: AutomationRunStatus[] = [];
        if (body.includeCompleted) statuses.push("completed");
        if (body.includeFailed) statuses.push("failed");
        if (body.includeCancelled) statuses.push("cancelled");
        if (body.includeInterrupted) statuses.push("interrupted");
        if (body.includeSkipped) statuses.push("skipped");
        return successResponse({ deletedRunIds: await purgeRuns(ctx.params["id"]!, { statuses, before: body.before }) });
      });
    },
  },
  "/api/automation-runs/:id": {
    ...run, description: "Read the run status or delete a finished run.",
    operations: {
      GET: { requestSchema: undefined, querySchema: CollectionReadOptionsSchema, automation: read },
      DELETE: { requestSchema: undefined, querySchema: undefined, automation: remove },
    },
    GET(req, ctx) {
      return respond(async () => {
        const id = ctx.params["id"]!;
        return await workMetadataResponse(req, { resource: "automation_run", id, notFound: { code: "automation_run_not_found", message: "Automation run not found" } })
          ?? await loadAutomationRunSummary(id) ?? missing();
      });
    },
    DELETE(_req, ctx) {
      return respond(async () => {
        await deleteRun(ctx.params["id"]!);
        return successResponse();
      });
    },
  },
  "/api/automation-runs/:id/trace": {
    ...run, description: "Inspect the run inputs, attachments, step states, typed results, errors, managed chats and reuse provenance.",
    operations: { GET: { requestSchema: undefined, querySchema: undefined, automation: read } },
    GET(_req, ctx) {
      return respond(async () => {
        const current = await loadAutomationRun(ctx.params["id"]!);
        return current ? { ...current.trace, attachments: current.attachments ?? [] } : missing();
      });
    },
  },
  "/api/automation-runs/:id/interrupt": {
    ...run, description: "Request cancellation of this run and its active steps.",
    operations: { POST: { requestSchema: undefined, querySchema: undefined, automation: { policy: "write", completion: "admission" } } },
    POST(_req, ctx) {
      return respond(async () => {
        const current = await loadAutomationRunSummary(ctx.params["id"]!);
        if (!current) return missing();
        await automationRunner.interruptRun(current);
        return await loadAutomationRunSummary(current.id) ?? missing();
      }, 202);
    },
  },
});
