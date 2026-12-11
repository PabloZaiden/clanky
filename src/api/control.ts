import { defineRoutes, type RouteContext } from "@/platform/server";
import { createLogger } from "@pablozaiden/webapp/server";
import {
  ControlToolInvocationSchema, ControlToolsQuerySchema, ControlToolsResponseSchema,
  ControlRequestSnapshotSchema, ControlDecisionSchema,
  ControlRequestsResponseSchema,
  ControlApprovalPolicySchema,
  CreateControlCredentialSchema, ControlCredentialSummarySchema,
  CONTROL_REQUEST_MAX_BYTES,
} from "@/contracts/schemas/control";
import { z } from "zod";
import { CLANKY_CONTROL_SCOPE } from "@/shared/context-api-key";
import { CONTROL_INTERACTION_TAG } from "../core/control-authority";
import type { ControlAccess, ControlSessionService } from "../core/control-session-service";
import type { ControlIntegrationService } from "../core/control-integration-service";
import { DomainError, isDomainError } from "../domain/domain-error";
import { parseAndValidate } from "./validation";
import { errorResponse } from "./helpers";
import { preferencesManager } from "../core/preferences-manager";
import { excludeFromAllAutomation, executionAutomation } from "./execution-automation";

const log = createLogger("api:control");
const NO_STORE = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
const ERROR_STATUS: Readonly<Record<string, number>> = {
  control_scope_required: 403, control_scope_invalid: 403, control_actor_mismatch: 403,
  control_origin_invalid: 403, control_workspace_administration_forbidden: 403,
  control_operation_unavailable: 403, control_reference_invalid: 400,
  control_credential_invalid: 401, control_credential_unavailable: 404, control_credential_expiry_invalid: 400,
  control_workspace_unavailable: 404, control_context_unavailable: 410,
  control_authority_unavailable: 403, control_context_ended: 410,
  control_request_unavailable: 410, control_tool_unavailable: 404,
  control_client_unavailable: 409,
  control_busy: 429, control_credential_limit: 409, control_cancelled: 499,
  control_unavailable: 503,
  control_request_invalid: 400, control_result_invalid: 502,
};

interface ControlApi {
  sessions: ControlSessionService;
  integrations: ControlIntegrationService;
  access: (request: Request, context: RouteContext) => Promise<ControlAccess>;
  mcp: (request: Request, context: RouteContext) => Promise<Response>;
}
let configured: ControlApi | undefined;
export function configureControlApi(api: ControlApi): void { configured = api; }
function control(): ControlApi {
  if (!configured) throw new DomainError("control_unavailable", "Application control is unavailable.");
  return configured;
}

export function controlErrorResponse(error: unknown): Response {
  const code = isDomainError(error) ? error.code : error instanceof z.ZodError ? "invalid_arguments" : "control_failed";
  const status = error instanceof z.ZodError ? 400 : ERROR_STATUS[code] ?? 500;
  log[status >= 500 ? "error" : "warn"]("Control request failed", { code, status });
  const response = errorResponse(code,
    isDomainError(error) && status < 500 ? error.message : "The control request could not be completed.",
    status, { ok: false, code, completion: status >= 500 ? "outcome_unknown" : "not_executed" });
  for (const [name, value] of Object.entries(NO_STORE)) response.headers.set(name, value);
  return response;
}

function requireAccountInteraction(context: RouteContext): void {
  context.requireUser();
  if (context.auth.kind === "server") {
    throw new DomainError("control_operation_unavailable", "Workspace executions cannot decide control requests or change approval policy.");
  }
}

function requireAccountOrExecution(context: RouteContext): void {
  context.requireUser();
  if (context.auth.kind === "server") control().sessions.requireGeneralExecution();
}

const EXCLUDED_INFRASTRUCTURE = excludeFromAllAutomation(
  "infrastructure",
  "Private control admission or transport endpoint, never an executable agent operation.",
);
const EXCLUDED_HUMAN_ONLY = excludeFromAllAutomation(
  "human-only",
  "Account-only approval interaction; workspace executions cannot approve operations or change approval policy.",
);

export const controlRoutes = defineRoutes({
  "/api/control/approval-policy": {
    auth: "user", sameOrigin: "always", tags: ["control"],
    description: "Read the per-user nonvoice approval policy; workspace executions cannot change it. Voice always requires confirmation.",
    operations: {
      GET: { responseSchema: ControlApprovalPolicySchema, automation: executionAutomation("read", "Approval policy is readable by admitted general executions.") },
      PUT: { requestSchema: ControlApprovalPolicySchema, responseSchema: ControlApprovalPolicySchema, automation: EXCLUDED_HUMAN_ONLY },
    },
    async GET(_req, ctx) {
      try {
        requireAccountOrExecution(ctx);
        return Response.json({ requireApproval: await preferencesManager.getControlApprovalRequired() }, { headers: NO_STORE });
      } catch (error) { return controlErrorResponse(error); }
    },
    async PUT(req, ctx) {
      try {
        requireAccountInteraction(ctx);
        const body = await parseAndValidate(ControlApprovalPolicySchema, req);
        if (!body.success) return body.response;
        await preferencesManager.setControlApprovalRequired(body.data.requireApproval);
        ctx.userRealtime.publishChanged("control-requests", { scope: "policy" });
        return Response.json(body.data, { headers: NO_STORE });
      } catch (error) { return controlErrorResponse(error); }
    },
  },
  "/api/control/tools": {
    auth: "user", sameOrigin: "mutations", scopes: [CLANKY_CONTROL_SCOPE], tags: ["control"],
    description: "Discover the scoped control catalog. Real managed-chat provenance may additionally enable optional browser tools.",
    operations: { GET: { querySchema: ControlToolsQuerySchema, responseSchema: ControlToolsResponseSchema, automation: EXCLUDED_INFRASTRUCTURE } },
    async GET(req, ctx) {
      try {
        const api = control();
        const query = ControlToolsQuerySchema.parse(Object.fromEntries(new URL(req.url).searchParams));
        return Response.json({ tools: await api.sessions.tools(await api.access(req, ctx), query.chatId) }, { headers: NO_STORE });
      } catch (error) { return controlErrorResponse(error); }
    },
  },
  "/api/control/tools/:name": {
    auth: "user", sameOrigin: "mutations", scopes: [CLANKY_CONTROL_SCOPE], tags: ["control"],
    description: "Invoke one authorized shared control tool. Browser context is provenance, not authority.",
    operations: { POST: { requestSchema: ControlToolInvocationSchema, automation: EXCLUDED_INFRASTRUCTURE } },
    async POST(req, ctx) {
      const body = await parseAndValidate(ControlToolInvocationSchema, req, { maxBodyBytes: CONTROL_REQUEST_MAX_BYTES });
      if (!body.success) return body.response;
      try {
        const api = control();
        return Response.json(await api.sessions.call(await api.access(req, ctx), {
          name: ctx.params["name"]!, input: body.data.input, browser: body.data.context, signal: req.signal,
        }), { headers: NO_STORE });
      } catch (error) { return controlErrorResponse(error); }
    },
  },
  "/api/control/requests": {
    auth: "user", sameOrigin: "always", tags: ["control"],
    description: "Pending control requests for the current user, without frozen arguments or operation results.",
    operations: { GET: { responseSchema: ControlRequestsResponseSchema, automation: executionAutomation("read", "Pending approvals are readable by admitted general executions.") } },
    async GET(_req, ctx) {
      try {
        const api = control();
        requireAccountOrExecution(ctx);
        return Response.json(await api.sessions.listPendingRequests(), { headers: NO_STORE });
      } catch (error) { return controlErrorResponse(error); }
    },
  },
  "/api/control/requests/:id": {
    auth: "user", sameOrigin: "mutations", scopes: [CLANKY_CONTROL_SCOPE],
    tags: ["control", CONTROL_INTERACTION_TAG],
    description: "Read a bounded control request or its result. Limited integrations inspect only their original grant; general workspace executions inspect their user's requests.",
    operations: { GET: { responseSchema: ControlRequestSnapshotSchema, automation: { policy: "read" } } },
    async GET(req, ctx) {
      try {
        const api = control();
        if (ctx.auth.kind === "api-key" && !ctx.auth.scopes.includes("*")
          || ctx.auth.kind === "bearer" && !ctx.auth.claims.scope.split(/\s+/).includes("*")) {
          const access = await api.access(req, ctx);
          return Response.json(api.sessions.withGrant(access.grant.id,
            () => api.sessions.getRequest(ctx.params["id"]!)), { headers: NO_STORE });
        }
        return Response.json(api.sessions.getRequest(ctx.params["id"]!), { headers: NO_STORE });
      } catch (error) { return controlErrorResponse(error); }
    },
  },
  "/api/control/requests/:id/decision": {
    auth: "user", sameOrigin: "always", tags: ["control"],
    description: "Account approval or rejection of an exact frozen control operation, excluded from workspace execution tools.",
    operations: { POST: { requestSchema: ControlDecisionSchema, automation: EXCLUDED_HUMAN_ONLY } },
    async POST(req, ctx) {
      try {
        const api = control();
        requireAccountInteraction(ctx);
        const body = await parseAndValidate(ControlDecisionSchema, req);
        if (!body.success) return body.response;
        return Response.json(await api.sessions.decide(ctx.params["id"]!, body.data.approved, req.signal), { headers: NO_STORE });
      } catch (error) { return controlErrorResponse(error); }
    },
  },
  "/api/control/consent-options": {
    auth: "user", sameOrigin: "always", tags: ["control"],
    description: "Read account grant choices for named scoped integrations.",
    operations: { GET: { automation: executionAutomation("read", "Integration grant choices are readable by admitted general executions.") } },
    async GET(_req, ctx) {
      try {
        const api = control();
        requireAccountOrExecution(ctx);
        return Response.json(await api.integrations.consentOptions(), { headers: NO_STORE });
      } catch (error) { return controlErrorResponse(error); }
    },
  },
  "/api/control/credentials": {
    auth: "user", sameOrigin: "always", tags: ["control"],
    description: "Manage owned named scoped service credentials. Creation returns a private token only once.",
    operations: {
      GET: { responseSchema: z.array(ControlCredentialSummarySchema), automation: executionAutomation("read", "Lists owned integration grants without their tokens.") },
      POST: { requestSchema: CreateControlCredentialSchema, automation: executionAutomation("confirm", "Creates a scoped integration credential.", { privateResponse: true }) },
    },
    async GET(_req, ctx) {
      try {
        const api = control();
        requireAccountOrExecution(ctx);
        return Response.json(await api.integrations.list(), { headers: NO_STORE });
      } catch (error) { return controlErrorResponse(error); }
    },
    async POST(req, ctx) {
      try {
        const api = control();
        requireAccountOrExecution(ctx);
        const body = await parseAndValidate(CreateControlCredentialSchema, req);
        if (!body.success) return body.response;
        const result = await api.integrations.create(body.data);
        ctx.realtime.publishChanged("control-credentials");
        return Response.json(result, { status: 201, headers: NO_STORE });
      } catch (error) { return controlErrorResponse(error); }
    },
  },
  "/api/control/credentials/:id": {
    auth: "user", sameOrigin: "always", tags: ["control"],
    description: "Revoke an owned named control integration.",
    operations: { DELETE: { automation: executionAutomation("confirm", "Revokes an owned scoped integration credential.") } },
    async DELETE(_req, ctx) {
      try {
        const api = control();
        requireAccountOrExecution(ctx);
        await api.integrations.revoke(ctx.params["id"]!);
        ctx.realtime.publishChanged("control-credentials");
        return Response.json({ revoked: true }, { headers: NO_STORE });
      } catch (error) { return controlErrorResponse(error); }
    },
  },
});

export const mcpRoutes = defineRoutes({
  "/mcp": {
    auth: "user", sameOrigin: "never", scopes: [CLANKY_CONTROL_SCOPE], tags: ["control"],
    description: "Scoped MCP HTTP service admission. Configured OAuth mounts reserve this exact resource before application routing.",
    operations: {
      GET: { automation: EXCLUDED_INFRASTRUCTURE }, POST: { automation: EXCLUDED_INFRASTRUCTURE }, DELETE: { automation: EXCLUDED_INFRASTRUCTURE },
    },
    async GET(req, ctx) { try { return await control().mcp(req, ctx); } catch (error) { return controlErrorResponse(error); } },
    async POST(req, ctx) { try { return await control().mcp(req, ctx); } catch (error) { return controlErrorResponse(error); } },
    async DELETE(req, ctx) { try { return await control().mcp(req, ctx); } catch (error) { return controlErrorResponse(error); } },
  },
});
