/**
 * Transport-neutral execution-host discovery routes.
 */

import { defineRoutes } from "@/platform/server";
import { createLogger } from "@pablozaiden/webapp/server";
import { z } from "zod";
import { executionHostService } from "../core/execution-host-service";
import { executionHostCommandService } from "../core/execution-host-command-service";
import { chatManager } from "../core/chat-manager";
import { CreateExecutionHostChatRequestSchema } from "@/contracts/schemas";
import {
  CheckExecutionHostPrerequisitesRequestSchema,
  DiscoverExecutionHostAddressesRequestSchema,
  DiscoverExecutionHostModelsRequestSchema,
  DiscoverExecutionHostProvidersRequestSchema,
  ExecutionHostDescriptorSchema,
  ExecutionHostExecRequestSchema,
  ExecutionHostExecResponseSchema,
  ExecutionHostProviderAuthStatusResponseSchema,
  GetEnvironmentTemplatesRequestSchema,
  ListCliSessionsQuerySchema,
  ListCliSessionsResponseSchema,
  ProviderAuthSessionSnapshotSchema,
  ProviderBinariesStatusQuerySchema,
  ProviderBinariesStatusResponseSchema,
  RecentExecutionHostModelResponseSchema,
  ResolveExecutionHostWorkingDirectoryRequestSchema,
  StartProviderAuthSessionRequestSchema,
  SubmitProviderAuthSessionInputRequestSchema,
  UpdateExecutionHostConfigurationSchema,
  UpdateProviderBinaryRequestSchema,
  UpdateProviderBinaryResponseSchema,
} from "@/contracts/schemas";
import {
  AGENT_PROVIDER_IDS,
  executionHostRefFromParts,
  type AgentProvider,
  type ExecutionHostRef,
} from "@/shared";
import { domainErrorResponse, errorResponse } from "./helpers";
import { excludeFromAllAutomation } from "./execution-automation";
import { parseAndValidate, validateRequest } from "./validation";
import { executionHostDiscoveryService } from "../core/execution-host-discovery-service";
import { getModelsForExecutionHost } from "../core/model-discovery";
import { executionHostConfigurationService } from "../core/execution-host-configuration-service";
import { providerAuthService } from "../core/provider-auth-service";
import { providerBinaryService } from "../core/provider-binaries";

const log = createLogger("api:execution-hosts");
const shortHostKindMessage = "Invalid execution host kind.";

function requireHostRef(
  kind: string,
  id: string,
  message = "Execution host kind must be local or mesh.",
): ExecutionHostRef | Response {
  return executionHostRefFromParts(kind, id) ?? errorResponse("execution_host_kind_invalid", message, 400);
}

async function resolveWorkingDirectoryResponse(
  kind: string,
  id: string,
  userId: string,
): Promise<Response> {
  const ref = requireHostRef(kind, id);
  if (ref instanceof Response) return ref;
  try {
    return Response.json(
      await executionHostService.resolveWorkingDirectory(ref, "global", {
        userId,
      }),
    );
  } catch (error) {
    log.error("Failed to resolve execution-host working directory", {
      kind: ref.kind,
      error: String(error),
    });
    return domainErrorResponse(error, {
      policy: "execution-hosts",
      fallback: {
        error: "execution_host_directory_unavailable",
        message: "Failed to resolve the execution-host working directory.",
        status: 500,
      },
    });
  }
}

export const executionHostRoutes = defineRoutes({
  "/api/execution-hosts": {
    auth: "user",
    sameOrigin: "mutations",
    description: "List execution hosts available to the current user.",
    responseSchema: z.array(ExecutionHostDescriptorSchema),
    operations: {
      GET: { requestSchema: undefined, querySchema: undefined, automation: { policy: "read" } },
    },
    async GET(): Promise<Response> {
      try {
        return Response.json(await executionHostService.listHosts("global"));
      } catch (error) {
        log.error("Failed to list execution hosts", { error: String(error) });
        return errorResponse(
          "execution_hosts_unavailable",
          "Failed to list execution hosts.",
          500,
        );
      }
    },
  },
  "/api/execution-hosts/:kind/:id/working-directory": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Resolve the configured or current directory of an execution host.",
    requestSchema: ResolveExecutionHostWorkingDirectoryRequestSchema,
    operations: {
      GET: {
        description: "Resolve an execution host's working directory.",
        requestSchema: undefined,
        querySchema: undefined,
        automation: { policy: "read" },
      },
      POST: {
        description: "Resolve an execution host's working directory.",
        requestSchema: ResolveExecutionHostWorkingDirectoryRequestSchema,
        querySchema: undefined,
        automation: {
          policy: "read",
        },
      },
    },
    async GET(_req, ctx): Promise<Response> {
      return await resolveWorkingDirectoryResponse(
        ctx.params["kind"]!,
        ctx.params["id"]!,
        ctx.requireUser().id,
      );
    },
    async POST(req, ctx): Promise<Response> {
      const validation = await parseAndValidate(
        ResolveExecutionHostWorkingDirectoryRequestSchema,
        req,
      );
      if (!validation.success) {
        return validation.response;
      }
      return await resolveWorkingDirectoryResponse(
        ctx.params["kind"]!,
        ctx.params["id"]!,
        ctx.requireUser().id,
      );
    },
  },
  "/api/execution-hosts/:kind/:id/exec": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Execute one non-interactive command on a registered execution host.",
    tags: ["execution-hosts", "execution"],
    requestSchema: ExecutionHostExecRequestSchema,
    responseSchema: ExecutionHostExecResponseSchema,
    operations: {
      POST: {
        requestSchema: ExecutionHostExecRequestSchema,
        querySchema: undefined,
        automation: {
          policy: "confirm",
          reason: "Runs an arbitrary command with the selected execution host's account permissions.",
        },
      },
    },
    async POST(req, ctx): Promise<Response> {
      ctx.server?.timeout(req, 0);
      const validation = await parseAndValidate(ExecutionHostExecRequestSchema, req);
      if (!validation.success) {
        return validation.response;
      }
      const ref = requireHostRef(ctx.params["kind"]!, ctx.params["id"]!);
      if (ref instanceof Response) return ref;
      const userId = ctx.requireUser().id;
      try {
        await executionHostService.requireCapability(
          ref,
          "commandExecution",
          "global",
          userId,
        );
        return Response.json(await executionHostCommandService.execute(
          ref,
          validation.data,
          req.signal,
          userId,
        ));
      } catch (error) {
        log.error("Failed to execute command on execution host", {
          kind: ref.kind,
          error: String(error),
        });
        return domainErrorResponse(error, {
          policy: "execution-hosts",
          fallback: {
            error: "execution_host_exec_failed",
            message: "Execution-host command execution failed.",
            status: 500,
          },
        });
      }
    },
  },
  "/api/execution-hosts/:kind/:id/addresses": {
    auth: "user",
    sameOrigin: "mutations",
    description: "List accessible IPv4 addresses on an execution host.",
    requestSchema: DiscoverExecutionHostAddressesRequestSchema,
    operations: {
      POST: {
        requestSchema: DiscoverExecutionHostAddressesRequestSchema,
        querySchema: undefined,
        automation: {
          policy: "read",
        },
      },
    },
    async POST(req, ctx): Promise<Response> {
      const validation = await parseAndValidate(
        DiscoverExecutionHostAddressesRequestSchema,
        req,
      );
      if (!validation.success) {
        return validation.response;
      }
      const ref = requireHostRef(ctx.params["kind"]!, ctx.params["id"]!);
      if (ref instanceof Response) return ref;
      try {
        await executionHostService.requireCapability(ref, "provisioning", "global");
        const addresses = await executionHostDiscoveryService.listAccessibleIpv4Addresses(ref, {
          operationId: `execution-host-addresses:${ctx.params["id"]!}`,
          directory: "/",
        });
        return Response.json({ addresses });
      } catch (error) {
        log.error("Failed to discover execution-host addresses", {
          kind: ref.kind,
          error: String(error),
        });
        return domainErrorResponse(error, {
          policy: "execution-hosts",
          fallback: {
            error: "execution_host_addresses_failed",
            message: "Failed to discover execution-host addresses.",
            status: 500,
          },
        });
      }
    },
  },
  "/api/execution-hosts/:kind/:id/configuration": {
    auth: "owner",
    sameOrigin: "mutations",
    description: "Update node-owned defaults for a local or Mesh execution host.",
    requestSchema: UpdateExecutionHostConfigurationSchema,
    operations: {
      PATCH: { requestSchema: UpdateExecutionHostConfigurationSchema, querySchema: undefined, automation: { policy: "write" } },
    },
    async PATCH(req, ctx): Promise<Response> {
      const validation = await parseAndValidate(
        UpdateExecutionHostConfigurationSchema,
        req,
      );
      if (!validation.success) {
        return validation.response;
      }
      const ref = requireHostRef(ctx.params["kind"]!, ctx.params["id"]!);
      if (ref instanceof Response) return ref;
      try {
        return Response.json(
          await executionHostConfigurationService.updateNodeDefaults(
            ref,
            validation.data,
            ctx.requireOwner().id,
          ),
        );
      } catch (error) {
        log.error("Failed to update execution-host configuration", {
          kind: ref.kind,
          error: String(error),
        });
        return domainErrorResponse(error, {
          policy: "execution-hosts",
          fallback: {
            error: "execution_host_configuration_failed",
            message: "Failed to update execution-host configuration.",
            status: 500,
          },
        });
      }
    },
  },
  "/api/execution-hosts/:kind/:id/chats": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Create a direct chat on an execution host (pass parentChatId to attach it as a dependent subagent chat); permission requests are automatically approved.",
    requestSchema: CreateExecutionHostChatRequestSchema,
    operations: {
      POST: {
        requestSchema: CreateExecutionHostChatRequestSchema,
        querySchema: undefined,
        automation: {
          policy: "confirm",
          reason: "Creates agent work with automatic permission approval.",
        },
      },
    },
    async POST(req, ctx): Promise<Response> {
      const validation = await parseAndValidate(CreateExecutionHostChatRequestSchema, req);
      if (!validation.success) {
        return validation.response;
      }
      const ref = requireHostRef(ctx.params["kind"]!, ctx.params["id"]!);
      if (ref instanceof Response) return ref;
      try {
        await executionHostService.requireCapability(
          ref,
          "commandExecution",
          "global",
          undefined,
          1,
        );
        const binding = await executionHostService.getBinding(ref, "global");
        await executionHostService.assertDirectoryExists(
          binding,
          validation.data.directory,
        );
        const chat = await chatManager.createExecutionHostChat({
          name: validation.data.name,
          parentChatId: validation.data.parentChatId,
          adapter: validation.data.adapter,
          executionHost: binding,
          directory: validation.data.directory,
          modelProviderID: validation.data.model?.providerID,
          modelID: validation.data.model?.modelID,
          modelVariant: validation.data.model?.variant,
          startWithPlan: validation.data.startWithPlan,
          autoContinueOnProviderLimit: validation.data.autoContinueOnProviderLimit,
          agentConfig: validation.data.agentConfig,
        });
        return Response.json(chat, { status: 201 });
      } catch (error) {
        log.error("Failed to create execution-host chat", {
          kind: ref.kind,
          error: String(error),
        });
        return domainErrorResponse(error, {
          policy: "execution-hosts",
          fallback: {
            error: "execution_host_chat_failed",
            message: "Failed to create execution-host chat.",
            status: 500,
          },
        });
      }
    },
  },
  "/api/execution-hosts/:kind/:id/prerequisites": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Check prerequisites on an execution host.",
    requestSchema: CheckExecutionHostPrerequisitesRequestSchema,
    operations: {
      POST: {
        requestSchema: CheckExecutionHostPrerequisitesRequestSchema,
        querySchema: undefined,
        automation: {
          policy: "read",
        },
      },
    },
    async POST(req, ctx): Promise<Response> {
      const validation = await parseAndValidate(CheckExecutionHostPrerequisitesRequestSchema, req);
      if (!validation.success) {
        return validation.response;
      }
      const ref = requireHostRef(ctx.params["kind"]!, ctx.params["id"]!, shortHostKindMessage);
      if (ref instanceof Response) return ref;
      try {
        const descriptor = await executionHostService.requireCapability(
          ref,
          "provisioning",
          "global",
        );
        const report = await executionHostDiscoveryService.checkPrerequisites(ref, {
          operationId: `prerequisites:${ctx.params["id"]!}`,
          localUserId: ctx.requireUser().id,
          directory: "/",
          repositoriesBasePath: descriptor.repositoriesBasePath,
          responseId: ctx.params["id"]!,
        });
        return Response.json(report);
      } catch (error) {
        log.error("Failed to check execution-host prerequisites", {
          kind: ref.kind,
          error: String(error),
        });
        return domainErrorResponse(error, {
          policy: "execution-hosts",
          fallback: {
            error: "execution_host_prerequisites_failed",
            message: "Failed to check execution-host prerequisites.",
            status: 500,
          },
        });
      }
    },
  },
  "/api/execution-hosts/:kind/:id/environment-templates": {
    auth: "user",
    sameOrigin: "mutations",
    description: "List Environment templates on an execution host.",
    requestSchema: GetEnvironmentTemplatesRequestSchema,
    operations: {
      POST: {
        requestSchema: GetEnvironmentTemplatesRequestSchema,
        querySchema: undefined,
        automation: {
          policy: "read",
        },
      },
    },
    async POST(req, ctx): Promise<Response> {
      const validation = await parseAndValidate(GetEnvironmentTemplatesRequestSchema, req);
      if (!validation.success) {
        return validation.response;
      }
      const ref = requireHostRef(ctx.params["kind"]!, ctx.params["id"]!, shortHostKindMessage);
      if (ref instanceof Response) return ref;
      try {
        await executionHostService.requireCapability(
          ref,
          "environmentLifecycle",
          "global",
        );
        await executionHostService.getBinding(ref, "global");
        const templates = await executionHostDiscoveryService.listEnvironmentTemplates(ref, {
          operationId: `environment-templates:${ctx.params["id"]!}`,
          localUserId: ctx.requireUser().id,
          directory: "/",
        });
        return Response.json(templates);
      } catch (error) {
        log.error("Failed to list execution-host Environment templates", {
          kind: ref.kind,
          error: String(error),
        });
        return domainErrorResponse(error, {
          policy: "execution-hosts",
          fallback: {
            error: "execution_host_templates_failed",
            message: "Failed to list execution-host Environment templates.",
            status: 500,
          },
        });
      }
    },
  },
  "/api/execution-hosts/:kind/:id/chat-providers": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Discover native harness providers available on an execution host.",
    requestSchema: DiscoverExecutionHostProvidersRequestSchema,
    operations: {
      POST: {
        requestSchema: DiscoverExecutionHostProvidersRequestSchema,
        querySchema: undefined,
        automation: {
          policy: "read",
        },
      },
    },
    async POST(req, ctx): Promise<Response> {
      const validation = await parseAndValidate(
        DiscoverExecutionHostProvidersRequestSchema,
        req,
      );
      if (!validation.success) {
        return validation.response;
      }
      const ref = requireHostRef(ctx.params["kind"]!, ctx.params["id"]!, shortHostKindMessage);
      if (ref instanceof Response) return ref;
      try {
        const results = await executionHostService.discoverAgentProviders(
          ref,
          "global",
          {
            operationId: `provider-discovery:${ctx.params["id"]!}`,
            directory: ".",
          },
        );
        return Response.json({ providers: results });
      } catch (error) {
        log.error("Failed to discover execution-host providers", {
          kind: ref.kind,
          error: String(error),
        });
        return domainErrorResponse(error, {
          policy: "execution-hosts",
          fallback: {
            error: "execution_host_provider_discovery_failed",
            message: "Failed to discover execution-host providers.",
            status: 500,
          },
        });
      }
    },
  },
  "/api/execution-hosts/:kind/:id/chat-models": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Discover native harness models for a provider on an execution host.",
    requestSchema: DiscoverExecutionHostModelsRequestSchema,
    operations: {
      POST: {
        requestSchema: DiscoverExecutionHostModelsRequestSchema,
        querySchema: undefined,
        automation: {
          policy: "read",
        },
      },
    },
    async POST(req, ctx): Promise<Response> {
      const validation = await parseAndValidate(
        DiscoverExecutionHostModelsRequestSchema,
        req,
      );
      if (!validation.success) {
        return validation.response;
      }
      const ref = requireHostRef(ctx.params["kind"]!, ctx.params["id"]!, shortHostKindMessage);
      if (ref instanceof Response) return ref;
      try {
        await executionHostService.requireCapability(
          ref,
          "commandExecution",
          "global",
          undefined,
          1,
        );
        const binding = await executionHostService.getBinding(ref, "global");
        const models = await getModelsForExecutionHost(
          binding,
          validation.data.directory,
          validation.data.providerID,
        );
        return Response.json(models);
      } catch (error) {
        log.error("Failed to discover execution-host models", {
          kind: ref.kind,
          providerID: validation.data.providerID,
          error: String(error),
        });
        return domainErrorResponse(error, {
          policy: "execution-hosts",
          fallback: {
            error: "execution_host_model_discovery_failed",
            message: "Failed to discover execution-host models.",
            status: 500,
          },
        });
      }
    },
  },
  "/api/execution-hosts/:kind/:id/recent-chat-model": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Get the provider and model from the most recently created direct chat on an execution host, including chats in Trash.",
    operations: {
      GET: {
        requestSchema: undefined,
        querySchema: undefined,
        responseSchema: RecentExecutionHostModelResponseSchema,
        automation: { policy: "read" },
      },
    },
    async GET(_req, ctx): Promise<Response> {
      const ref = requireHostRef(ctx.params["kind"]!, ctx.params["id"]!, shortHostKindMessage);
      if (ref instanceof Response) return ref;
      try {
        const binding = await executionHostService.getBinding(ref, "global");
        const recent = await chatManager.getMostRecentExecutionHostChatModel(binding.targetKey);
        return Response.json({ recent });
      } catch (error) {
        log.error("Failed to resolve recent execution-host chat model", {
          kind: ref.kind,
          error: String(error),
        });
        return domainErrorResponse(error, {
          policy: "execution-hosts",
          fallback: {
            error: "execution_host_recent_model_failed",
            message: "Failed to resolve recent execution-host model.",
            status: 500,
          },
        });
      }
    },
  },
  "/api/execution-hosts/:kind/:id/provider-auth": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Check native provider authentication status on an execution host.",
    responseSchema: ExecutionHostProviderAuthStatusResponseSchema,
    operations: {
      GET: {
        requestSchema: undefined,
        querySchema: z.object({
          providers: z.string().max(200).optional(),
        }),
        responseSchema: ExecutionHostProviderAuthStatusResponseSchema,
        automation: { policy: "read" },
      },
    },
    async GET(req, ctx): Promise<Response> {
      const ref = requireHostRef(ctx.params["kind"]!, ctx.params["id"]!);
      if (ref instanceof Response) return ref;
      const url = new URL(req.url);
      const rawProviders = url.searchParams.get("providers");
      let providers: AgentProvider[] | undefined;
      if (rawProviders && rawProviders.trim().length > 0) {
        const parsed: AgentProvider[] = [];
        const allowed = new Set<string>(AGENT_PROVIDER_IDS);
        for (const item of rawProviders.split(",")) {
          const trimmed = item.trim();
          if (!trimmed) continue;
          if (!allowed.has(trimmed)) {
            return errorResponse(
              "invalid_provider",
              `Unsupported provider: ${trimmed}`,
              400,
            );
          }
          parsed.push(trimmed as AgentProvider);
        }
        if (parsed.length > 0) {
          providers = parsed;
        }
      }
      try {
        const status = await providerAuthService.getStatus(ref, {
          providers,
          userId: ctx.requireUser().id,
          signal: req.signal,
        });
        return Response.json(status);
      } catch (error) {
        log.error("Failed to check execution-host provider auth status", {
          kind: ref.kind,
          error: String(error),
        });
        return domainErrorResponse(error, {
          policy: "execution-hosts",
          fallback: {
            error: "provider_auth_status_failed",
            message: "Failed to check provider authentication status.",
            status: 500,
          },
        });
      }
    },
  },
  "/api/execution-hosts/:kind/:id/provider-auth/sessions": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Start an official interactive provider sign-in session on an execution host.",
    requestSchema: StartProviderAuthSessionRequestSchema,
    responseSchema: ProviderAuthSessionSnapshotSchema,
    operations: {
      POST: {
        requestSchema: StartProviderAuthSessionRequestSchema,
        querySchema: undefined,
        responseSchema: ProviderAuthSessionSnapshotSchema,
        automation: excludeFromAllAutomation(
          "infrastructure",
          "Interactive provider sign-in requires direct user browser interaction or credential entry.",
        ),
      },
    },
    async POST(req, ctx): Promise<Response> {
      const validation = await parseAndValidate(StartProviderAuthSessionRequestSchema, req);
      if (!validation.success) {
        return validation.response;
      }
      const ref = requireHostRef(ctx.params["kind"]!, ctx.params["id"]!);
      if (ref instanceof Response) return ref;
      try {
        const snapshot = await providerAuthService.startSession(ref, validation.data, {
          userId: ctx.requireUser().id,
          signal: req.signal,
        });
        return Response.json(snapshot, { status: 201 });
      } catch (error) {
        log.error("Failed to start provider auth session", {
          kind: ref.kind,
          providerID: validation.data.providerID,
          method: validation.data.method,
          error: String(error),
        });
        return domainErrorResponse(error, {
          policy: "execution-hosts",
          fallback: {
            error: "provider_auth_failed",
            message: "Failed to start provider sign-in.",
            status: 500,
          },
        });
      }
    },
  },
  "/api/execution-hosts/:kind/:id/provider-auth/sessions/:sessionId": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Poll or cancel an active provider sign-in session on an execution host.",
    operations: {
      GET: {
        requestSchema: undefined,
        querySchema: undefined,
        responseSchema: ProviderAuthSessionSnapshotSchema,
        automation: excludeFromAllAutomation(
          "infrastructure",
          "Provider sign-in sessions are private to the interactive client.",
        ),
      },
      DELETE: {
        requestSchema: undefined,
        querySchema: undefined,
        automation: excludeFromAllAutomation(
          "infrastructure",
          "Provider sign-in sessions are private to the interactive client.",
        ),
      },
    },
    async GET(req, ctx): Promise<Response> {
      const ref = requireHostRef(ctx.params["kind"]!, ctx.params["id"]!);
      if (ref instanceof Response) return ref;
      try {
        const snapshot = await providerAuthService.pollSession(ref, ctx.params["sessionId"]!, {
          userId: ctx.requireUser().id,
          signal: req.signal,
        });
        return Response.json(snapshot);
      } catch (error) {
        log.error("Failed to poll provider auth session", {
          kind: ref.kind,
          error: String(error),
        });
        return domainErrorResponse(error, {
          policy: "execution-hosts",
          fallback: {
            error: "provider_auth_poll_failed",
            message: "Failed to check provider sign-in status.",
            status: 500,
          },
        });
      }
    },
    async DELETE(req, ctx): Promise<Response> {
      const ref = requireHostRef(ctx.params["kind"]!, ctx.params["id"]!);
      if (ref instanceof Response) return ref;
      try {
        const result = await providerAuthService.cancelSession(ref, ctx.params["sessionId"]!, {
          userId: ctx.requireUser().id,
          signal: req.signal,
        });
        return Response.json(result);
      } catch (error) {
        log.error("Failed to cancel provider auth session", {
          kind: ref.kind,
          error: String(error),
        });
        return domainErrorResponse(error, {
          policy: "execution-hosts",
          fallback: {
            error: "provider_auth_cancel_failed",
            message: "Failed to cancel provider sign-in.",
            status: 500,
          },
        });
      }
    },
  },
  "/api/execution-hosts/:kind/:id/provider-auth/sessions/:sessionId/input": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Submit user input, consent, or account selection to an active provider sign-in session.",
    requestSchema: SubmitProviderAuthSessionInputRequestSchema,
    responseSchema: ProviderAuthSessionSnapshotSchema,
    operations: {
      POST: {
        requestSchema: SubmitProviderAuthSessionInputRequestSchema,
        querySchema: undefined,
        responseSchema: ProviderAuthSessionSnapshotSchema,
        automation: excludeFromAllAutomation(
          "infrastructure",
          "Provider sign-in input requires direct user interaction.",
        ),
      },
    },
    async POST(req, ctx): Promise<Response> {
      const validation = await parseAndValidate(SubmitProviderAuthSessionInputRequestSchema, req);
      if (!validation.success) {
        return validation.response;
      }
      const ref = requireHostRef(ctx.params["kind"]!, ctx.params["id"]!);
      if (ref instanceof Response) return ref;
      try {
        const snapshot = await providerAuthService.submitSessionInput(
          ref,
          ctx.params["sessionId"]!,
          validation.data,
          {
            userId: ctx.requireUser().id,
            signal: req.signal,
          },
        );
        return Response.json(snapshot);
      } catch (error) {
        log.error("Failed to submit provider auth session input", {
          kind: ref.kind,
          error: String(error),
        });
        return domainErrorResponse(error, {
          policy: "execution-hosts",
          fallback: {
            error: "provider_auth_submit_failed",
            message: "Failed to submit provider sign-in input.",
            status: 500,
          },
        });
      }
    },
  },
  "/api/execution-hosts/:kind/:id/cli-sessions": {
    auth: "user",
    sameOrigin: "mutations",
    description: "List external provider CLI sessions available on an execution host.",
    responseSchema: ListCliSessionsResponseSchema,
    operations: {
      GET: {
        description: "List external provider CLI sessions on an execution host for import.",
        requestSchema: undefined,
        querySchema: ListCliSessionsQuerySchema,
        responseSchema: ListCliSessionsResponseSchema,
        automation: { policy: "read" },
      },
    },
    async GET(req, ctx): Promise<Response> {
      const ref = requireHostRef(ctx.params["kind"]!, ctx.params["id"]!);
      if (ref instanceof Response) return ref;

      const rawQuery: Record<string, string> = {};
      for (const [key, value] of new URL(req.url).searchParams.entries()) {
        if (value.trim().length > 0 || key === "provider" || key === "limit") {
          rawQuery[key] = value;
        }
      }
      const validation = validateRequest(ListCliSessionsQuerySchema, rawQuery);
      if (!validation.success) {
        return validation.response;
      }

      try {
        const result = await chatManager.listCliSessions(ref, validation.data, {
          userId: ctx.requireUser().id,
          signal: req.signal,
        });
        return Response.json(result);
      } catch (error) {
        log.error("Failed to list execution-host CLI sessions", {
          kind: ref.kind,
          provider: validation.data.provider,
          error: String(error),
        });
        return domainErrorResponse(error, {
          policy: "execution-hosts",
          fallback: {
            error: "cli_sessions_list_failed",
            message: "Failed to list CLI sessions.",
            status: 500,
          },
        });
      }
    },
  },
  "/api/execution-hosts/:kind/:id/provider-binaries": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Check installed and latest versions of native provider CLI binaries on an execution host.",
    responseSchema: ProviderBinariesStatusResponseSchema,
    operations: {
      GET: {
        requestSchema: undefined,
        querySchema: ProviderBinariesStatusQuerySchema,
        responseSchema: ProviderBinariesStatusResponseSchema,
        automation: { policy: "read" },
      },
    },
    async GET(req, ctx): Promise<Response> {
      const ref = requireHostRef(ctx.params["kind"]!, ctx.params["id"]!);
      if (ref instanceof Response) return ref;

      const rawQuery: Record<string, string> = {};
      for (const [key, value] of new URL(req.url).searchParams.entries()) {
        rawQuery[key] = value;
      }
      const query = validateRequest(ProviderBinariesStatusQuerySchema, rawQuery);
      if (!query.success) return query.response;

      try {
        const result = await providerBinaryService.getExecutionHostStatus(ref, {
          refresh: query.data.refresh === "true",
          userId: ctx.requireUser().id,
          signal: req.signal,
        });
        return Response.json(result);
      } catch (error) {
        log.error("Failed to check execution-host provider binaries", {
          kind: ref.kind,
          error: String(error),
        });
        return domainErrorResponse(error, {
          policy: "execution-hosts",
          fallback: {
            error: "provider_binaries_check_failed",
            message: "Failed to check provider binaries.",
            status: 500,
          },
        });
      }
    },
  },
  "/api/execution-hosts/:kind/:id/provider-binaries/update": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Update a native provider CLI binary on an execution host.",
    requestSchema: UpdateProviderBinaryRequestSchema,
    responseSchema: UpdateProviderBinaryResponseSchema,
    operations: {
      POST: {
        requestSchema: UpdateProviderBinaryRequestSchema,
        querySchema: undefined,
        responseSchema: UpdateProviderBinaryResponseSchema,
        automation: {
          policy: "confirm",
          reason: "Runs the provider CLI update command on the selected execution host.",
        },
      },
    },
    async POST(req, ctx): Promise<Response> {
      ctx.server?.timeout(req, 0);
      const ref = requireHostRef(ctx.params["kind"]!, ctx.params["id"]!);
      if (ref instanceof Response) return ref;

      const validation = await parseAndValidate(UpdateProviderBinaryRequestSchema, req);
      if (!validation.success) return validation.response;

      try {
        const result = await providerBinaryService.updateExecutionHostBinary(
          ref,
          validation.data.adapter,
          {
            userId: ctx.requireUser().id,
            signal: req.signal,
          },
        );
        return Response.json(result);
      } catch (error) {
        log.error("Failed to update execution-host provider binary", {
          kind: ref.kind,
          adapter: validation.data.adapter,
          error: String(error),
        });
        return domainErrorResponse(error, {
          policy: "execution-hosts",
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
