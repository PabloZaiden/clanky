import { defineRoutes, type RouteContext } from "@/platform/server";
/**
 * User preferences API routes.
 *
 * - GET/PUT /api/preferences/last-model
 * - GET/PUT /api/preferences/last-directory
 * - GET/PUT /api/preferences/github-username
 * - GET/PUT /api/preferences/markdown-rendering
 * - GET/PUT /api/preferences/file-explorer-full-tree
 * - GET/PUT /api/preferences/quick-chat
 * - GET/PUT /api/preferences/scheduler-timezone
 *
 * @module api/models/preferences-routes
 */

import { createLogger } from "@pablozaiden/webapp/server";
import { isDomainError } from "../../domain/domain-error";
import { preferencesManager } from "../../core/preferences-manager";
import { agentNotificationService } from "../../core/agent-notification-service";
import {
  AgentNotificationSettingsSchema,
  AgentNotificationWebhookUrlSchema,
  SetAgentNotificationSettingsSchema,
} from "@/contracts/schemas/agent-notifications";
import { parseAndValidate, validateRequest } from "../validation";
import { domainErrorResponse, internalErrorResponse } from "../helpers";
import { workspaceOperation } from "../workspace-delegation";
import { CLANKY_REALTIME_RESOURCES } from "@/shared/realtime";
import { WorkerUpdatePreferencesSchema } from "@/contracts/schemas/worker-update";
import {
  SetLastModelRequestSchema,
  SetLastDirectoryRequestSchema,
  SetGithubUsernameRequestSchema,
  SetMarkdownRenderingRequestSchema,
  SetFileExplorerFullTreeRequestSchema,
  SetSchedulerTimezoneRequestSchema,
  SchedulerTimezoneQuerySchema,
  SetQuickChatSettingsRequestSchema,
  SetPromptTemplatesRequestSchema,
  TranslationSettingsSchema,
  AgentInstructionsSchema,
  SetAgentInstructionsRequestSchema,
} from "@/contracts/schemas";

const log = createLogger("api:preferences");

function logPreferenceSaveFailure(preference: string, error: unknown): void {
  log.error("Failed to save preference", {
    preference,
    error: String(error),
  });
}

/**
 * Preferences API routes.
 */
export const preferencesRoutes = defineRoutes({
  "/api/preferences/agent-instructions": {
    auth: "user",
    sameOrigin: "mutations",
    tags: ["preferences"],
    description: "Read or update user-level custom agent instructions.",
    operations: {
      GET: {
        requestSchema: undefined,
        querySchema: undefined,
        responseSchema: AgentInstructionsSchema,
        automation: { policy: "read" },
      },
      PUT: {
        requestSchema: SetAgentInstructionsRequestSchema,
        querySchema: undefined,
        responseSchema: AgentInstructionsSchema,
        automation: { policy: "write" },
      },
    },
    async GET(): Promise<Response> {
      return Response.json({ instructions: await preferencesManager.getAgentInstructions() });
    },
    async PUT(req: Request, ctx): Promise<Response> {
      const result = await parseAndValidate(SetAgentInstructionsRequestSchema, req);
      if (!result.success) return result.response;
      try {
        await preferencesManager.setAgentInstructions(result.data.instructions);
        ctx.userRealtime.publishChanged(CLANKY_REALTIME_RESOURCES.agentInstructions);
        return Response.json({ instructions: result.data.instructions });
      } catch (error) {
        logPreferenceSaveFailure("agent-instructions", error);
        return internalErrorResponse(error, {
          error: "save_failed",
          message: "Failed to save agent instructions",
          status: 500,
        });
      }
    },
  },

  "/api/preferences/translation": {
    auth: "user",
    sameOrigin: "mutations",
    tags: ["preferences"],
    description: "Configure opt-in message translation with up to two distinct target languages.",
    operations: {
      GET: {
        requestSchema: undefined,
        querySchema: undefined,
        responseSchema: TranslationSettingsSchema,
        automation: { policy: "read" },
      },
      PUT: {
        requestSchema: TranslationSettingsSchema,
        querySchema: undefined,
        responseSchema: TranslationSettingsSchema,
        automation: { policy: "write" },
      },
    },
    async GET(): Promise<Response> {
      return Response.json(await preferencesManager.getTranslationSettings());
    },
    async PUT(req: Request, ctx): Promise<Response> {
      const result = await parseAndValidate(TranslationSettingsSchema, req);
      if (!result.success) return result.response;
      try {
        await preferencesManager.setTranslationSettings(result.data);
        ctx.userRealtime.publishChanged(CLANKY_REALTIME_RESOURCES.translationSettings);
        return Response.json(result.data);
      } catch (error) {
        logPreferenceSaveFailure("translation", error);
        return internalErrorResponse(error, {
          error: "save_failed",
          message: "Failed to save translation settings",
          status: 500,
        });
      }
    },
  },

  "/api/preferences/notifications": {
    auth: "user",
    sameOrigin: "mutations",
    tags: ["preferences"],
    description: "Configure and read notification preferences, payload mode, and event toggles. Responses omit webhookUrl; use GET /api/preferences/notifications/webhook-url to read the saved webhook URL.",
    operations: {
      GET: {
        description: "Read notification preferences, payload mode, and delivery status without the saved webhook URL. Returns JSON AgentNotificationSettings; use GET /api/preferences/notifications/webhook-url to read the saved webhook URL.",
        requestSchema: undefined, querySchema: undefined,
        responseSchema: AgentNotificationSettingsSchema,
        automation: { policy: "read" },
      },
      PUT: {
        description: "Update notification preferences, payload template, or webhook URL inline. Returns sanitized JSON AgentNotificationSettings without echoing webhookUrl.",
        requestSchema: SetAgentNotificationSettingsSchema, querySchema: undefined,
        responseSchema: AgentNotificationSettingsSchema,
        automation: { policy: "confirm", reason: "Changes notification delivery preferences or the saved webhook URL." },
      },
    },
    async GET(): Promise<Response> {
      try {
        return Response.json(await agentNotificationService.settings(), { headers: { "Cache-Control": "no-store" } });
      } catch {
        log.error("Failed to load notification settings");
        return Response.json({ error: "notification_settings_failed", message: "Could not load notification settings." }, { status: 500 });
      }
    },
    async PUT(req: Request): Promise<Response> {
      const body = await parseAndValidate(SetAgentNotificationSettingsSchema, req, { maxBodyBytes: 512 * 1024 });
      if (!body.success) return body.response;
      try {
        return Response.json(await agentNotificationService.configure(body.data), { headers: { "Cache-Control": "no-store" } });
      } catch {
        log.error("Failed to save notification settings");
        return Response.json({ error: "notification_settings_failed", message: "Could not save notification settings." }, { status: 500 });
      }
    },
  },

  "/api/preferences/notifications/webhook-url": {
    auth: "user",
    sameOrigin: "mutations",
    tags: ["preferences"],
    description: "Read only the saved notification webhook URL. Returns JSON { \"webhookUrl\": string | null }.",
    operations: {
      GET: {
        description: "Read only the saved notification webhook URL. Returns JSON { \"webhookUrl\": string | null }.",
        requestSchema: undefined, querySchema: undefined,
        responseSchema: AgentNotificationWebhookUrlSchema,
        automation: { policy: "read" },
      },
    },
    async GET(): Promise<Response> {
      try {
        return Response.json({ webhookUrl: await agentNotificationService.getWebhookUrl() }, { headers: { "Cache-Control": "no-store" } });
      } catch {
        log.error("Failed to load notification webhook URL");
        return Response.json({ error: "notification_settings_failed", message: "Could not load notification webhook URL." }, { status: 500 });
      }
    },
  },

  "/api/preferences/worker-updates": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Read the saved maintenance mode and inherited automatic-workspace release channel.",
    operations: {
      GET: {
        requestSchema: undefined,
        querySchema: undefined,
        responseSchema: WorkerUpdatePreferencesSchema,
        automation: { policy: "read" },
      },
    },
    async GET(): Promise<Response> {
      try {
        return Response.json(await preferencesManager.getWorkerUpdatePreferences());
      } catch (error) {
        log.error("Failed to read worker update preferences", { error: String(error) });
        return internalErrorResponse(error, {
          error: "worker_update_preferences_failed",
          message: "Failed to read worker update preferences",
          status: 500,
        });
      }
    },
  },

  "/api/preferences/last-model": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Persist the user's most recently used model.",
    requestSchema: SetLastModelRequestSchema,
    operations: {
      GET: { description: "Read the last-used model.", requestSchema: undefined, querySchema: undefined, automation: { policy: "read" } },
      PUT: { requestSchema: SetLastModelRequestSchema, querySchema: undefined, automation: { policy: "write" } },
    },
    /**
     * GET /api/preferences/last-model - Get the last used model.
     *
     * @returns ModelConfig object or null if none set
     */
    async GET(_req: Request, _ctx: RouteContext): Promise<Response> {
      const lastModel = await preferencesManager.getLastModel();
      return Response.json(lastModel ?? null);
    },

    /**
     * PUT /api/preferences/last-model - Set the last used model.
     *
     * Request Body:
     * - providerID (required): Provider ID (e.g., "anthropic")
     * - modelID (required): Model ID (e.g., "claude-sonnet-4-20250514")
     * - variant (required): Model variant (e.g., "thinking"); use an empty string for the default
     *
     * @returns Success response
     */
    async PUT(req: Request, _ctx): Promise<Response> {
      const result = await parseAndValidate(SetLastModelRequestSchema, req);
      if (!result.success) {
        return result.response;
      }

      try {
        await preferencesManager.setLastModel({
          providerID: result.data.providerID,
          modelID: result.data.modelID,
          variant: result.data.variant,
        });

        return Response.json({ success: true });
      } catch (error) {
        logPreferenceSaveFailure("last-model", error);
        return internalErrorResponse(error, {
          error: "save_failed",
          message: "Failed to save the last model preference",
          status: 500,
        });
      }
    },
  },


  "/api/preferences/last-directory": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Persist the user's last selected directory.",
    requestSchema: SetLastDirectoryRequestSchema,
    operations: {
      GET: { description: "Read the last-selected directory.", requestSchema: undefined, querySchema: undefined, automation: { policy: "read" } },
      PUT: { requestSchema: SetLastDirectoryRequestSchema, querySchema: undefined, automation: { policy: "write" } },
    },
    /**
     * GET /api/preferences/last-directory - Get the last used working directory.
     *
     * @returns Directory path string or null if none set
     */
    async GET(_req: Request, _ctx: RouteContext): Promise<Response> {
      const lastDirectory = await preferencesManager.getLastDirectory();
      return Response.json(lastDirectory ?? null);
    },

    /**
     * PUT /api/preferences/last-directory - Set the last used working directory.
     *
     * Request Body:
     * - directory (required): Absolute path to the directory
     *
     * @returns Success response
     */
    async PUT(req: Request, _ctx): Promise<Response> {
      const result = await parseAndValidate(SetLastDirectoryRequestSchema, req);
      if (!result.success) {
        return result.response;
      }

      try {
        await preferencesManager.setLastDirectory(result.data.directory);

        return Response.json({ success: true });
      } catch (error) {
        logPreferenceSaveFailure("last-directory", error);
        return internalErrorResponse(error, {
          error: "save_failed",
          message: "Failed to save the last directory preference",
          status: 500,
        });
      }
    },
  },

  "/api/preferences/github-username": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Persist the user's optional GitHub username.",
    requestSchema: SetGithubUsernameRequestSchema,
    operations: {
      GET: { description: "Read the GitHub username preference.", requestSchema: undefined, querySchema: undefined, automation: { policy: "read" } },
      PUT: { requestSchema: SetGithubUsernameRequestSchema, querySchema: undefined, automation: { policy: "write" } },
    },
    async GET(_req: Request, _ctx: RouteContext): Promise<Response> {
      const githubUsername = await preferencesManager.getGithubUsername();
      return Response.json({ githubUsername: githubUsername ?? null });
    },

    async PUT(req: Request, _ctx): Promise<Response> {
      const result = await parseAndValidate(SetGithubUsernameRequestSchema, req);
      if (!result.success) {
        return result.response;
      }

      try {
        await preferencesManager.setGithubUsername(result.data.githubUsername);
        const githubUsername = await preferencesManager.getGithubUsername();
        return Response.json({
          success: true,
          githubUsername: githubUsername ?? null,
        });
      } catch (error) {
        logPreferenceSaveFailure("github-username", error);
        return internalErrorResponse(error, {
          error: "save_failed",
          message: "Failed to save the GitHub username preference",
          status: 500,
        });
      }
    },
  },

  "/api/preferences/markdown-rendering": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Persist markdown rendering preferences.",
    requestSchema: SetMarkdownRenderingRequestSchema,
    operations: {
      GET: { description: "Read the markdown rendering preference.", requestSchema: undefined, querySchema: undefined, automation: { policy: "read" } },
      PUT: { requestSchema: SetMarkdownRenderingRequestSchema, querySchema: undefined, automation: { policy: "write" } },
    },
    /**
     * GET /api/preferences/markdown-rendering - Get markdown rendering preference.
     *
     * @returns Boolean indicating if markdown rendering is enabled
     */
    async GET(_req: Request, _ctx: RouteContext): Promise<Response> {
      const enabled = await preferencesManager.getMarkdownRenderingEnabled();
      return Response.json({ enabled });
    },

    /**
     * PUT /api/preferences/markdown-rendering - Set markdown rendering preference.
     *
     * Request Body:
     * - enabled (required): Boolean - true to enable, false to disable
     *
     * @returns Success response
     */
    async PUT(req: Request, _ctx): Promise<Response> {
      const result = await parseAndValidate(SetMarkdownRenderingRequestSchema, req);
      if (!result.success) {
        return result.response;
      }

      try {
        await preferencesManager.setMarkdownRenderingEnabled(result.data.enabled);

        return Response.json({ success: true });
      } catch (error) {
        logPreferenceSaveFailure("markdown-rendering", error);
        return internalErrorResponse(error, {
          error: "save_failed",
          message: "Failed to save the markdown rendering preference",
          status: 500,
        });
      }
    },
  },

  "/api/preferences/file-explorer-full-tree": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Persist file explorer tree loading preferences.",
    requestSchema: SetFileExplorerFullTreeRequestSchema,
    operations: {
      GET: { description: "Read the full-tree file explorer preference.", requestSchema: undefined, querySchema: undefined, automation: { policy: "read" } },
      PUT: { requestSchema: SetFileExplorerFullTreeRequestSchema, querySchema: undefined, automation: { policy: "write" } },
    },
    /**
     * GET /api/preferences/file-explorer-full-tree - Get file explorer loading preference.
     *
     * @returns Boolean indicating if the explorer should load the full tree at once
     */
    async GET(_req: Request, _ctx: RouteContext): Promise<Response> {
      const enabled = await preferencesManager.getFileExplorerFullTreeEnabled();
      return Response.json({ enabled });
    },

    /**
     * PUT /api/preferences/file-explorer-full-tree - Set file explorer loading preference.
     *
     * Request Body:
     * - enabled (required): Boolean - true to load the full tree at once, false for lazy loading
     *
     * @returns Success response
     */
    async PUT(req: Request, _ctx): Promise<Response> {
      const result = await parseAndValidate(SetFileExplorerFullTreeRequestSchema, req);
      if (!result.success) {
        return result.response;
      }

      try {
        await preferencesManager.setFileExplorerFullTreeEnabled(result.data.enabled);

        return Response.json({ success: true });
      } catch (error) {
        logPreferenceSaveFailure("file-explorer-full-tree", error);
        return internalErrorResponse(error, {
          error: "save_failed",
          message: "Failed to save the file explorer preference",
          status: 500,
        });
      }
    },
  },


  "/api/preferences/quick-chat": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Persist quick chat workspace and model preferences.",
    requestSchema: SetQuickChatSettingsRequestSchema,
    operations: {
      GET: { description: "Read Quick Chat workspace and model preferences.", requestSchema: undefined, querySchema: undefined, automation: { policy: "read" } },
      PUT: { requestSchema: SetQuickChatSettingsRequestSchema, querySchema: undefined, automation: { policy: "write" } },
    },
    async GET(_req: Request, _ctx: RouteContext): Promise<Response> {
      const settings = await preferencesManager.getQuickChatSettings();
      return Response.json(settings);
    },

    async PUT(req: Request, _ctx): Promise<Response> {
      const result = await parseAndValidate(SetQuickChatSettingsRequestSchema, req);
      if (!result.success) {
        return result.response;
      }

      try {
        const settings = {
          workspaceId: result.data.workspaceId,
          model: result.data.model,
          useWorktree: result.data.useWorktree,
        };
        await preferencesManager.setQuickChatSettings(settings);
        return Response.json({ success: true, settings });
      } catch (error) {
        if (isDomainError(error) && error.code === "workspace_not_found") {
          return domainErrorResponse(error, {
            mappings: {
              workspace_not_found: {
                error: "workspace_not_found",
                message: "Workspace not found",
                status: 404,
              },
            },
            fallback: {
              error: "not_found",
              message: "Workspace not found",
              status: 404,
            },
          });
        }
        logPreferenceSaveFailure("quick-chat", error);
        return internalErrorResponse(error, {
          error: "save_failed",
          message: "Failed to save quick chat settings",
          status: 500,
        });
      }
    },
  },

  "/api/preferences/prompt-templates": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Read and update the authenticated user's custom templates and built-in planning-template enablement and position.",
    requestSchema: SetPromptTemplatesRequestSchema,
    operations: {
      GET: {
        description: "Read the authenticated user's ordered custom templates and built-in planning-template enablement and position.",
        requestSchema: undefined,
        querySchema: undefined,
        automation: { policy: "read" },
      },
      PUT: {
        requestSchema: SetPromptTemplatesRequestSchema,
        querySchema: undefined,
        automation: { policy: "write" },
      },
    },
    async GET(_req: Request, _ctx: RouteContext): Promise<Response> {
      return Response.json(await preferencesManager.getPromptTemplates());
    },

    async PUT(req: Request, ctx): Promise<Response> {
      const result = await parseAndValidate(SetPromptTemplatesRequestSchema, req);
      if (!result.success) {
        return result.response;
      }

      try {
        await preferencesManager.setPromptTemplates(result.data.templates, result.data.planningTemplateEnabled, result.data.planningTemplateIndex);
        ctx.userRealtime.publishChanged(CLANKY_REALTIME_RESOURCES.promptTemplates);
        return Response.json({ success: true, ...await preferencesManager.getPromptTemplates() });
      } catch (error) {
        logPreferenceSaveFailure("prompt-templates", error);
        return internalErrorResponse(error, {
          error: "save_failed",
          message: "Failed to save message templates",
          status: 500,
        });
      }
    },
  },

  "/api/preferences/scheduler-timezone": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Persist the scheduler timezone preference.",
    operations: {
      GET: {
        description: "Read scheduling defaults from the selected workspace's controller, or the current user's defaults.",
        delegation: workspaceOperation("workspace"),
        requestSchema: undefined,
        querySchema: SchedulerTimezoneQuerySchema,
        automation: { policy: "read" },
      },
      PUT: { requestSchema: SetSchedulerTimezoneRequestSchema, querySchema: undefined, automation: { policy: "write" } },
    },
    async GET(req: Request, _ctx: RouteContext): Promise<Response> {
      const query = validateRequest(SchedulerTimezoneQuerySchema, Object.fromEntries(new URL(req.url).searchParams));
      if (!query.success) return query.response;
      try {
        const timezone = await preferencesManager.getSchedulerTimezone(query.data.workspaceId);
        return Response.json({ timezone });
      } catch (error) {
        const response = domainErrorResponse(error, {
          policy: "workspaces",
          fallback: {
            error: "scheduling_defaults_failed",
            message: "Failed to load scheduling defaults",
            status: 500,
          },
        });
        if (response.status >= 500) log.error("Failed to read scheduling defaults", { error: String(error) });
        else log.warn("Scheduling defaults unavailable", { error: String(error) });
        return response;
      }
    },

    async PUT(req: Request, _ctx): Promise<Response> {
      const result = await parseAndValidate(SetSchedulerTimezoneRequestSchema, req);
      if (!result.success) {
        return result.response;
      }

      try {
        await preferencesManager.setSchedulerTimezone(result.data.timezone);
        return Response.json({ success: true, timezone: result.data.timezone });
      } catch (error) {
        logPreferenceSaveFailure("scheduler-timezone", error);
        return internalErrorResponse(error, {
          error: "save_failed",
          message: "Failed to save the scheduler timezone preference",
          status: 500,
        });
      }
    },
  },
});
