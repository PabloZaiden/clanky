import { workspaceOperation } from "../workspace-delegation";
import { defineRoutes } from "@/platform/server";
import { createLogger } from "@pablozaiden/webapp/server";
import { chatManager } from "../../core/chat-manager";
import { loadAutomationRunSummary } from "../../persistence/automations";
import { isDomainError } from "../../domain/domain-error";
import { isModelEnabled } from "../../core/model-discovery";
import { preferencesManager } from "../../core/preferences-manager";
import { getChatWorkspaceId, isStandaloneChat, isWorkspaceChat, resolveChatAdapter } from "@/shared/chat";
import {
  CreateChatRequestSchema,
  ImportCliSessionRequestSchema,
  UpdateChatRequestSchema,
} from "@/contracts/schemas";
import { errorResponse, internalErrorResponse, requireWorkspace, successResponse } from "../helpers";
import { parseAndValidate } from "../validation";
import { chatActionErrorResponse, toLightweightChat } from "./helpers";
import { WorkspaceFilterQuerySchema } from "../route-schemas";
import { CollectionReadOptionsSchema, CompactChatPageSchema, WorkCollectionReadOptionsSchema } from "@/contracts/schemas/resource-read";
import { readWorkCollection, readWorkCollectionItem } from "../../core/work-read-service";
import { readScope } from "../../client-sdk/collaboration/resource-read";
import { resourcePageResponse, workMetadataResponse } from "../resource-reads";
import { getCollaborationActor, getWorkspaceAccessAuthority } from "../../context/user-context";
import { z } from "zod";

const log = createLogger("api:chats");

async function validateQuickChatRequestModel(body: {
  workspaceId: string;
  adapter?: import("@/shared/settings").HarnessAdapter;
  model: { providerID: string; modelID: string; variant?: string };
}): Promise<Response | null> {
  try {
    await preferencesManager.validateQuickChatModel(body);
    return null;
  } catch (error) {
    if (isDomainError(error) && error.code === "quick_chat_model_mismatch") {
      return internalErrorResponse(
        error,
        {
          error: "quick_chat_model_mismatch",
          message: "Chat model validation failed",
          status: 400,
        },
        undefined,
        "chats",
      );
    }
    throw error;
  }
}

export const chatsCrudRoutes = defineRoutes({
  "/api/chats": {
    delegation: workspaceOperation("chat", { collection: true }),
    partialResults: { header: "X-Clanky-Partial" },
    auth: "user",
    sameOrigin: "mutations",
    description: "List chats or create a chat session.",
    requestSchema: CreateChatRequestSchema,
    operations: {
      GET: {
        description: "List standalone chats, optionally filtered by workspace, or pass parentChatId to list a parent chat's dependent subagent chats.",
        requestSchema: undefined,
        querySchema: WorkspaceFilterQuerySchema.safeExtend(WorkCollectionReadOptionsSchema.shape).extend({
          includePrivatePullRequests: z.enum(["true", "false"]).optional(),
        }),
        automation: { policy: "read", receiptSchema: CompactChatPageSchema },
      },
      POST: {
        description: "Create a chat (pass parentChatId to attach it as a dependent subagent chat); permission requests are automatically approved.",
        requestSchema: CreateChatRequestSchema,
        querySchema: undefined,
        automation: { policy: "confirm", reason: "Creates agent work with automatic permission approval." },
      },
    },
    async GET(req: Request, _ctx): Promise<Response> {
      const url = new URL(req.url);
      const workspaceId = url.searchParams.get("workspaceId");
      const parentChatId = url.searchParams.get("parentChatId");
      if (url.searchParams.get("view") === "compact" && url.searchParams.get("section") === "details" && url.searchParams.has("item")) {
        return Response.json(await readWorkCollectionItem({
          resource: "chat", workspaceId: workspaceId ?? undefined,
          options: WorkCollectionReadOptionsSchema.parse(Object.fromEntries(url.searchParams)),
        }));
      }
      if (url.searchParams.get("view") === "compact" && !url.searchParams.has("section") && !url.searchParams.has("item")) {
        return resourcePageResponse(await readWorkCollection({
          resource: "chat", workspaceId: workspaceId ?? undefined,
          options: WorkCollectionReadOptionsSchema.parse(Object.fromEntries(url.searchParams)),
          scope: readScope(_ctx.requireUser().id, url),
        }));
      }
      const chats = parentChatId
        ? (await chatManager.getChildChatSummaries(parentChatId)).filter((chat) =>
            !workspaceId || chat.config.workspaceId === workspaceId,
          )
        : workspaceId
          ? await chatManager.getChatSummariesByWorkspace(workspaceId)
          : await chatManager.getChatSummaries();
      if (getCollaborationActor()?.kind !== "user" || getWorkspaceAccessAuthority()) return Response.json(chats);
      return Response.json(await chatManager.withCachedPullRequests(
        chats, url.searchParams.get("includePrivatePullRequests") === "true",
      ));
    },

    async POST(req: Request, _ctx): Promise<Response> {
      const validation = await parseAndValidate(CreateChatRequestSchema, req);
      if (!validation.success) {
        return validation.response;
      }

      const body = validation.data;
      const workspace = await requireWorkspace(body.workspaceId);
      if (workspace instanceof Response) {
        return workspace;
      }

      if (body.quick) {
        if (!body.model) {
          return errorResponse("invalid_request", "model is required for quick chats", 400);
        }
        const quickChatValidation = await validateQuickChatRequestModel({
          workspaceId: body.workspaceId,
          adapter: body.adapter,
          model: body.model,
        });
        if (quickChatValidation) {
          return quickChatValidation;
        }
      }

      try {
        const link = body.automationContext;
        if (link && "runId" in link) {
          const run = await loadAutomationRunSummary(link.runId);
          if (run?.configSnapshot.workspaceId !== workspace.id ||
              (link.step && !run.trace.steps.some(step => step.key === link.step))) {
            return errorResponse("automation_run_not_found", "Run or step not found in this workspace.", 404);
          }
        }
        const chat = await chatManager.createChat({
          automationContext: link,
          name: body.name,
          workspaceId: workspace.id,
          adapter: body.adapter,
          parentChatId: body.parentChatId,
          modelProviderID: body.model?.providerID,
          modelID: body.model?.modelID,
          modelVariant: body.model?.variant,
          useWorktree: body.useWorktree,
          useSelectedBranchForWorktree: body.useSelectedBranchForWorktree,
          useChatNameAsBranch: body.useChatNameAsBranch,
          startWithPlan: body.startWithPlan,
          autoContinueOnProviderLimit: body.autoContinueOnProviderLimit,
          baseBranch: body.baseBranch,
          repositoryBases: body.repositoryBases,
          directory: body.directory,
          agentConfig: body.agentConfig,
          syncBaseBranch: !body.quick,
          prepareWorktreeOnCreate: false,
        });
        return Response.json(await toLightweightChat(chat), { status: 201 });
      } catch (error) {
        const knownErrorResponse = chatActionErrorResponse(error);
        if (knownErrorResponse) {
          return knownErrorResponse;
        }
        log.error("Failed to create chat", {
          workspaceId: body.workspaceId,
          error: String(error),
        });
        return internalErrorResponse(error, {
          error: "create_failed",
          message: "Failed to create chat",
          status: 500,
        }, undefined, "chats");
      }
    },
  },

  "/api/chats/import-cli-session": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Import an external provider CLI session from an execution host into a workspace or execution-host chat.",
    requestSchema: ImportCliSessionRequestSchema,
    operations: {
      POST: {
        description: "Import an external provider CLI session into a new workspace or execution-host chat configured to continue from history; permission requests are automatically approved.",
        requestSchema: ImportCliSessionRequestSchema,
        querySchema: undefined,
        automation: {
          policy: "confirm",
          reason: "Imports an external CLI session into a new workspace or execution-host chat with automatic permission approval.",
        },
      },
    },
    async POST(req: Request, ctx): Promise<Response> {
      const validation = await parseAndValidate(ImportCliSessionRequestSchema, req);
      if (!validation.success) {
        return validation.response;
      }

      const body = validation.data;
      if (body.workspaceId) {
        const workspace = await requireWorkspace(body.workspaceId);
        if (workspace instanceof Response) {
          return workspace;
        }
      }

      try {
        const chat = await chatManager.importCliSession(body, {
          userId: ctx.requireUser().id,
          signal: req.signal,
        });
        return Response.json(await toLightweightChat(chat), { status: 201 });
      } catch (error) {
        const knownErrorResponse = chatActionErrorResponse(error);
        if (knownErrorResponse) {
          return knownErrorResponse;
        }
        log.error("Failed to import CLI session", {
          workspaceId: body.workspaceId,
          targetHostKind: body.executionHost?.kind,
          provider: body.source.provider,
          hostKind: body.source.hostKind,
          error: String(error),
        });
        return internalErrorResponse(error, {
          error: "import_cli_session_failed",
          message: "Failed to import CLI session",
          status: 500,
        }, undefined, "chats");
      }
    },
  },

  "/api/chats/:id/new-here": {
    delegation: workspaceOperation("chat"),
    auth: "user",
    sameOrigin: "mutations",
    description: "Create a fresh chat in the source chat's current workspace directory; permission requests are automatically approved.",
    operations: {
      POST: {
        requestSchema: undefined,
        querySchema: undefined,
        automation: { policy: "confirm", reason: "Creates a new chat with automatic permission approval." },
      },
    },
    async POST(_req: Request, ctx): Promise<Response> {
      const chatId = ctx.params["id"]!;
      try {
        const chat = await chatManager.createChatHere(chatId);
        return Response.json(await toLightweightChat(chat), { status: 201 });
      } catch (error) {
        const knownErrorResponse = chatActionErrorResponse(error);
        if (knownErrorResponse) {
          return knownErrorResponse;
        }
        log.error("Failed to create chat in current directory", {
          chatId,
          error: String(error),
        });
        return internalErrorResponse(error, {
          error: "create_failed",
          message: "Failed to create chat",
          status: 500,
        }, undefined, "chats");
      }
    },
  },

  "/api/chats/:id": {
    delegation: workspaceOperation("chat"),
    auth: "user",
    sameOrigin: "mutations",
    description: "Read, update, or delete a chat session; remote cleanup may continue after deletion.",
    requestSchema: UpdateChatRequestSchema,
    operations: {
      GET: {
        description: "Read the current chat summary and queued interactions.",
        requestSchema: undefined,
        querySchema: CollectionReadOptionsSchema,
        automation: { policy: "read" },
      },
      PATCH: {
        description: "Update a chat's name, model, branch, worktree, or privacy.",
        requestSchema: UpdateChatRequestSchema,
        querySchema: undefined,
        automation: { policy: "write" },
      },
      DELETE: {
        description: "Move a standalone chat to Trash for 30 days.",
        requestSchema: undefined,
        querySchema: undefined,
        automation: {
          policy: "confirm",
          reason: "Deletes the chat and stops its active work. Standalone chats are recoverable for 30 days; agent conversations are deleted permanently.",
        },
      },
    },
    async GET(_req: Request, ctx): Promise<Response> {
      const compact = await workMetadataResponse(_req, { resource: "chat", id: ctx.params["id"]!, notFound: { code: "not_found", message: "Chat not found" } });
      if (compact) return compact;
      const chat = await chatManager.getChatSummary(ctx.params["id"]!);
      if (!chat) {
        return errorResponse("not_found", "Chat not found", 404);
      }
      return Response.json(chat);
    },

    async PATCH(req: Request, ctx): Promise<Response> {
      const existing = await chatManager.getChatSummary(ctx.params["id"]!);
      if (!existing) {
        return errorResponse("not_found", "Chat not found", 404);
      }

      const validation = await parseAndValidate(UpdateChatRequestSchema, req);
      if (!validation.success) {
        return validation.response;
      }

      if (validation.data.model && isWorkspaceChat(existing)) {
        const workspaceId = getChatWorkspaceId(existing);
        const workspace = await requireWorkspace(workspaceId);
        if (workspace instanceof Response) {
          return workspace;
        }
        const chatAdapter = resolveChatAdapter(existing, workspace) ?? workspace.serverSettings.agent.adapter;
        const modelValidation = await isModelEnabled(
          workspaceId,
          validation.data.model.providerID,
          validation.data.model.modelID,
          chatAdapter,
        );
        if (!modelValidation.enabled) {
          return errorResponse(
            modelValidation.errorCode ?? "model_not_enabled",
            modelValidation.error ?? "The selected model is not available",
          );
        }
      }

      try {
        const updated = await chatManager.updateChat(ctx.params["id"]!, validation.data);
        if (!updated) {
          return errorResponse("not_found", "Chat not found", 404);
        }
        return Response.json(await toLightweightChat(updated));
      } catch (error) {
        const knownErrorResponse = chatActionErrorResponse(error);
        if (knownErrorResponse) {
          return knownErrorResponse;
        }
        log.error("Failed to update chat", { chatId: ctx.params["id"]!, error: String(error) });
        return internalErrorResponse(error, {
          error: "update_failed",
          message: "Failed to update chat",
          status: 500,
        }, undefined, "chats");
      }
    },

    async DELETE(_req: Request, ctx): Promise<Response> {
      const chat = await chatManager.getChatSummary(ctx.params["id"]!);
      if (!chat) {
        return errorResponse("not_found", "Chat not found", 404);
      }

      try {
        if (isStandaloneChat(chat)) {
          await chatManager.trashChat(ctx.params["id"]!);
        } else if (!await chatManager.deleteChat(ctx.params["id"]!)) {
          return errorResponse("not_found", "Chat not found", 404);
        }
        return successResponse();
      } catch (error) {
        log.error("Failed to delete chat", { chatId: ctx.params["id"]!, error: String(error) });
        return internalErrorResponse(error, {
          error: "delete_failed",
          message: "Failed to delete chat",
          status: 500,
        }, undefined, "chats");
      }
    },
  },
});
