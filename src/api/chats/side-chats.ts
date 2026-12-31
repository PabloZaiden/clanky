import { CreateSideChatRequestSchema } from "@/contracts/schemas";
import { defineRoutes } from "@/platform/server";
import { createLogger } from "@pablozaiden/webapp/server";
import { chatManager } from "../../core/chat-manager";
import { workspaceOperation } from "../workspace-delegation";
import { excludeFromAllAutomation } from "../execution-automation";
import { parseAndValidate } from "../validation";
import {
  errorResponse,
  internalErrorResponse,
  successResponse,
} from "../helpers";
import { chatActionErrorResponse, toLightweightChat } from "./helpers";

const log = createLogger("api:chats:side-chats");

export const chatsSideChatRoutes = defineRoutes({
  "/api/side-chats/attention": {
    auth: "user",
    sameOrigin: "mutations",
    description: "List non-deleted Side chats that currently require user attention (pending question, pending permission, waiting, blocked, or failed).",
    operations: {
      GET: {
        requestSchema: undefined,
        querySchema: undefined,
        automation: { policy: "read" },
      },
    },
    async GET(): Promise<Response> {
      try {
        const items = await chatManager.listAttentionSideChats();
        return Response.json({ items });
      } catch (error) {
        log.error("Failed to list attention Side chats", { error: String(error) });
        return internalErrorResponse(error, {
          error: "side_chats_attention_failed",
          message: "Failed to list Side chats needing attention",
          status: 500,
        }, undefined, "chats");
      }
    },
  },

  "/api/chats/:id/side-chats": {
    delegation: workspaceOperation("chat"),
    auth: "user",
    sameOrigin: "mutations",
    description: "List or create multi-turn forked Side chats under a parent chat.",
    operations: {
      GET: {
        requestSchema: undefined,
        querySchema: undefined,
        automation: { policy: "read" },
      },
      POST: {
        requestSchema: CreateSideChatRequestSchema,
        querySchema: undefined,
        automation: {
          policy: "write",
          hiddenInputs: ["clientId", "submissionId"],
          completion: "admission",
        },
      },
    },
    async GET(_req: Request, ctx): Promise<Response> {
      try {
        const sideChats = await chatManager.listSideChats(ctx.params["id"]!);
        return Response.json({ sideChats });
      } catch (error) {
        const knownErrorResponse = chatActionErrorResponse(error);
        if (knownErrorResponse) {
          return knownErrorResponse;
        }
        log.error("Failed to list Side chats", { chatId: ctx.params["id"]!, error: String(error) });
        return internalErrorResponse(error, {
          error: "list_side_chats_failed",
          message: "Failed to list Side chats",
          status: 500,
        }, undefined, "chats");
      }
    },
    async POST(req: Request, ctx): Promise<Response> {
      const validation = await parseAndValidate(CreateSideChatRequestSchema, req);
      if (!validation.success) {
        return validation.response;
      }
      try {
        const created = await chatManager.createSideChat(ctx.params["id"]!, {
          name: validation.data.name,
          model: validation.data.model,
          message: validation.data.message ?? undefined,
          attachments: validation.data.attachments,
          clientId: validation.data.clientId,
          submissionId: validation.data.submissionId,
        });
        return Response.json({
          sideChat: await toLightweightChat(created),
        }, { status: 201 });
      } catch (error) {
        const knownErrorResponse = chatActionErrorResponse(error);
        if (knownErrorResponse) {
          return knownErrorResponse;
        }
        log.error("Failed to create Side chat", { chatId: ctx.params["id"]!, error: String(error) });
        return internalErrorResponse(error, {
          error: "create_side_chat_failed",
          message: "Failed to create Side chat",
          status: 500,
        }, undefined, "chats");
      }
    },
  },

  "/api/chats/:id/side-chats/:sideChatId": {
    delegation: workspaceOperation("chat"),
    auth: "user",
    sameOrigin: "mutations",
    description: "Delete a single Side chat under a parent chat.",
    operations: {
      DELETE: {
        requestSchema: undefined,
        querySchema: undefined,
        automation: {
          policy: "confirm",
          reason: "Permanently deletes an individual Side chat and stops any active stream inside it.",
        },
      },
    },
    async DELETE(_req: Request, ctx): Promise<Response> {
      try {
        const deleted = await chatManager.deleteSideChat(ctx.params["id"]!, ctx.params["sideChatId"]!);
        if (!deleted) {
          return errorResponse("not_found", "Side chat not found", 404);
        }
        return successResponse({ deleted: true, sideChatId: ctx.params["sideChatId"]! });
      } catch (error) {
        const knownErrorResponse = chatActionErrorResponse(error);
        if (knownErrorResponse) {
          return knownErrorResponse;
        }
        log.error("Failed to delete Side chat", {
          chatId: ctx.params["id"]!,
          sideChatId: ctx.params["sideChatId"]!,
          error: String(error),
        });
        return internalErrorResponse(error, {
          error: "delete_side_chat_failed",
          message: "Failed to delete Side chat",
          status: 500,
        }, undefined, "chats");
      }
    },
  },

  "/api/chats/:id/side-chats/:sideChatId/retry": {
    delegation: workspaceOperation("chat"),
    auth: "user",
    sameOrigin: "mutations",
    description: "Retry initializing a failed or stopped Side chat and dispatch its queued messages.",
    operations: {
      POST: {
        requestSchema: undefined,
        querySchema: undefined,
        automation: {
          policy: "write",
          completion: "admission",
        },
      },
    },
    async POST(_req: Request, ctx): Promise<Response> {
      try {
        const retried = await chatManager.retrySideChatBootstrap(
          ctx.params["id"]!,
          ctx.params["sideChatId"]!,
        );
        return successResponse({
          sideChat: await toLightweightChat(retried),
        });
      } catch (error) {
        const knownErrorResponse = chatActionErrorResponse(error);
        if (knownErrorResponse) {
          return knownErrorResponse;
        }
        log.error("Failed to retry Side chat bootstrap", {
          chatId: ctx.params["id"]!,
          sideChatId: ctx.params["sideChatId"]!,
          error: String(error),
        });
        return internalErrorResponse(error, {
          error: "retry_side_chat_failed",
          message: "Failed to retry Side chat",
          status: 500,
        }, undefined, "chats");
      }
    },
  },

  "/api/chats/:id/queued-messages/:messageId/move-to-side-chat": {
    delegation: workspaceOperation("chat"),
    auth: "user",
    sameOrigin: "mutations",
    description: "Atomically move an unclaimed queued message from the parent chat into a newly forked Side chat.",
    operations: {
      POST: {
        requestSchema: undefined,
        querySchema: undefined,
        automation: excludeFromAllAutomation(
          "human-only",
          "Converting a queued UI message into a Side chat is an interactive queue action.",
        ),
      },
    },
    async POST(_req: Request, ctx): Promise<Response> {
      try {
        const { parentChat, sideChat } = await chatManager.moveQueuedMessageToSideChat(
          ctx.params["id"]!,
          ctx.params["messageId"]!,
        );
        return successResponse({
          parentChat: await toLightweightChat(parentChat),
          sideChat: await toLightweightChat(sideChat),
        });
      } catch (error) {
        const knownErrorResponse = chatActionErrorResponse(error);
        if (knownErrorResponse) {
          return knownErrorResponse;
        }
        log.error("Failed to move queued message to Side chat", {
          chatId: ctx.params["id"]!,
          messageId: ctx.params["messageId"]!,
          error: String(error),
        });
        return internalErrorResponse(error, {
          error: "move_queued_message_to_side_chat_failed",
          message: "Failed to move queued message to Side chat",
          status: 500,
        }, undefined, "chats");
      }
    },
  },
});
