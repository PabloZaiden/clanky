import { workspaceOperation } from "../workspace-delegation";
import { defineRoutes } from "@/platform/server";
import { createLogger } from "@pablozaiden/webapp/server";
import { chatManager } from "../../core/chat-manager";
import { isStandaloneChat } from "@/shared/chat";
import {
  InterruptChatRequestSchema,
  ReconnectChatRequestSchema,
} from "@/contracts/schemas";
import { errorResponse, internalErrorResponse } from "../helpers";
import { parseAndValidate } from "../validation";
import { chatActionErrorResponse, toLightweightChat } from "./helpers";
import { RecoverChatProviderLimitRequestSchema } from "@/contracts/schemas/chat";
import { excludeFromAllAutomation } from "../execution-automation";

const log = createLogger("api:chats");

export const chatsLifecycleRoutes = defineRoutes({
  "/api/chats/:id/provider-recovery": {
    delegation: workspaceOperation("chat"),
    auth: "user",
    sameOrigin: "mutations",
    description: "Continue a provider-blocked chat, schedule one-interruption automatic continuation, or cancel it.",
    operations: {
      POST: {
        requestSchema: RecoverChatProviderLimitRequestSchema,
        querySchema: undefined,
        automation: excludeFromAllAutomation("human-only", "Automatic continuation requires explicit user authorization; executions cannot enable it."),
      },
    },
    async POST(req: Request, ctx): Promise<Response> {
      const chatId = ctx.params["id"]!;
      if (!await chatManager.getChatSummary(chatId)) return errorResponse("not_found", "Chat not found", 404);
      const validation = await parseAndValidate(RecoverChatProviderLimitRequestSchema, req);
      if (!validation.success) return validation.response;
      try {
        const updated = await chatManager.recoverProviderLimit(chatId, validation.data.action);
        return Response.json(await toLightweightChat(updated));
      } catch (error) {
        const known = chatActionErrorResponse(error);
        if (known) return known;
        log.error("Failed to recover provider-blocked chat", { chatId, error: String(error) });
        return internalErrorResponse(error, {
          error: "provider_recovery_failed", message: "Failed to recover provider-blocked chat", status: 500,
        }, undefined, "chats");
      }
    },
  },
  "/api/chats/:id/done": {
    delegation: workspaceOperation("chat"),
    auth: "user",
    sameOrigin: "mutations",
    description: "Mark a standalone chat as done.",
    operations: {
      POST: { requestSchema: undefined, querySchema: undefined, automation: { policy: "write" } },
    },
    async POST(_req: Request, ctx): Promise<Response> {
      const chatId = ctx.params["id"]!;
      const existing = await chatManager.getChat(chatId);
      if (!existing) {
        return errorResponse("not_found", "Chat not found", 404);
      }
      if (!isStandaloneChat(existing)) {
        return errorResponse(
          "chat_not_markable",
          "Only standalone chats can be marked as done",
          409,
        );
      }

      try {
        const updated = await chatManager.markChatDone(chatId);
        if (!updated) {
          return errorResponse("not_found", "Chat not found", 404);
        }
        return Response.json(await toLightweightChat(updated));
      } catch (error) {
        const knownErrorResponse = chatActionErrorResponse(error);
        if (knownErrorResponse) {
          return knownErrorResponse;
        }
        log.error("Failed to mark chat as done", { chatId, error: String(error) });
        return internalErrorResponse(error, {
          error: "mark_done_failed",
          message: "Failed to mark chat as done",
          status: 500,
        }, undefined, "chats");
      }
    },
  },

  "/api/chats/:id/interrupt": {
    delegation: workspaceOperation("chat"),
    auth: "user",
    sameOrigin: "mutations",
    description: "Interrupt an active chat run.",
    requestSchema: InterruptChatRequestSchema,
    operations: {
      POST: { requestSchema: InterruptChatRequestSchema, querySchema: undefined, automation: { policy: "write", completion: "admission" } },
    },
    async POST(req: Request, ctx): Promise<Response> {
      const existing = await chatManager.getChat(ctx.params["id"]!);
      if (!existing) {
        return errorResponse("not_found", "Chat not found", 404);
      }

      const validation = await parseAndValidate(InterruptChatRequestSchema, req);
      if (!validation.success) {
        return validation.response;
      }

      try {
        const updated = await chatManager.interruptChat(ctx.params["id"]!, validation.data.reason);
        if (!updated) {
          return errorResponse("not_found", "Chat not found", 404);
        }
        return Response.json(await toLightweightChat(updated));
      } catch (error) {
        const knownErrorResponse = chatActionErrorResponse(error);
        if (knownErrorResponse) {
          return knownErrorResponse;
        }
        log.error("Failed to interrupt chat", { chatId: ctx.params["id"]!, error: String(error) });
        return internalErrorResponse(error, {
          error: "interrupt_failed",
          message: "Failed to interrupt chat",
          status: 500,
        }, undefined, "chats");
      }
    },
  },

  "/api/chats/:id/reconnect": {
    delegation: workspaceOperation("chat"),
    auth: "user",
    sameOrigin: "mutations",
    description: "Reconnect a chat session to its backend runtime.",
    requestSchema: ReconnectChatRequestSchema,
    operations: {
      POST: {
        requestSchema: ReconnectChatRequestSchema,
        querySchema: undefined,
        automation: {
          policy: "write",
          completion: "admission",
        },
      },
    },
    async POST(req: Request, ctx): Promise<Response> {
      const chat = await chatManager.getChat(ctx.params["id"]!);
      if (!chat) {
        return errorResponse("not_found", "Chat not found", 404);
      }

      try {
        const validation = await parseAndValidate(ReconnectChatRequestSchema, req, { allowEmptyBody: true });
        if (!validation.success) {
          return validation.response;
        }
        const reconnected = await chatManager.reconnectSession(ctx.params["id"]!);
        if (!reconnected) {
          return errorResponse("not_found", "Chat not found", 404);
        }
        return Response.json(await toLightweightChat(reconnected));
      } catch (error) {
        const knownErrorResponse = chatActionErrorResponse(error);
        if (knownErrorResponse) {
          return knownErrorResponse;
        }
        log.error("Failed to reconnect chat", { chatId: ctx.params["id"]!, error: String(error) });
        return internalErrorResponse(error, {
          error: "reconnect_failed",
          message: "Failed to reconnect chat",
          status: 500,
        }, undefined, "chats");
      }
    },
  },

  "/api/chats/:id/continue-from-history": {
    delegation: workspaceOperation("chat"),
    auth: "user",
    sameOrigin: "mutations",
    description: "Create a fresh native chat session that can consult the persisted chat history.",
    requestSchema: ReconnectChatRequestSchema,
    operations: {
      POST: {
        requestSchema: ReconnectChatRequestSchema,
        querySchema: undefined,
        automation: {
          policy: "write",
          completion: "admission",
        },
      },
    },
    async POST(req: Request, ctx): Promise<Response> {
      const chatId = ctx.params["id"]!;
      const chat = await chatManager.getChatSummary(chatId);
      if (!chat) {
        return errorResponse("not_found", "Chat not found", 404);
      }

      try {
        const validation = await parseAndValidate(
          ReconnectChatRequestSchema,
          req,
          { allowEmptyBody: true },
        );
        if (!validation.success) {
          return validation.response;
        }
        const recovered = await chatManager.continueFromHistory(chatId, {
          signal: req.signal,
        });
        if (!recovered) {
          return errorResponse("not_found", "Chat not found", 404);
        }
        return Response.json(await toLightweightChat(recovered));
      } catch (error) {
        const knownErrorResponse = chatActionErrorResponse(error);
        if (knownErrorResponse) {
          return knownErrorResponse;
        }
        log.error("Failed to continue chat from history", {
          chatId,
          error: String(error),
        });
        return internalErrorResponse(error, {
          error: "continue_from_history_failed",
          message: "Failed to continue chat from history",
          status: 500,
        }, undefined, "chats");
      }
    },
  },
});
