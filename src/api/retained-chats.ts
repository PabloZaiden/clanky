/**
 * Read-only API for exploring, filtering, and searching purged chat history
 * retained by the account.
 */
import { defineRoutes } from "@/platform/server";
import { createLogger } from "@pablozaiden/webapp/server";
import {
  RetainedChatDetailQuerySchema,
  RetainedChatDetailSchema,
  RetainedChatEntriesPageSchema,
  RetainedChatEntriesQuerySchema,
  RetainedChatSearchPageSchema,
  RetainedChatSearchQuerySchema,
  RetainedChatsPageSchema,
  RetainedChatsQuerySchema,
  RetainedChatTurnsPageSchema,
  RetainedChatTurnsQuerySchema,
} from "@/contracts/schemas/retained-chats";
import { retainedChatService } from "../core/retained-chat-service";
import { isDomainError } from "../domain/domain-error";
import { domainErrorResponse, errorResponse } from "./helpers";
import { workspaceOperation } from "./workspace-delegation";

const log = createLogger("api:retained-chats");

const RETAINED_CHAT_LIST_DELEGATION = {
  ...workspaceOperation("retained-chat", { collection: true }),
  action: "retained-chat-list",
  bindings: [
    ...workspaceOperation("retained-chat", { collection: true }).bindings!,
    { source: "query" as const, name: "parentChatId", resource: "retained-chat" as const },
  ],
};

const RETAINED_CHAT_SEARCH_DELEGATION = {
  ...workspaceOperation("retained-chat", { collection: true }),
  action: "retained-chat-search",
};

function retainedChatError(error: unknown): Response {
  const known = isDomainError(error) && (
    error.code === "invalid_retained_chat_cursor" || error.code === "invalid_retained_chat_query"
  );
  if (known) log.warn("Retained chat query failed", { code: error.code });
  else log.error("Retained chat query failed", { error: String(error) });
  return domainErrorResponse(error, {
    mappings: {
      invalid_retained_chat_cursor: { status: 400, message: "Invalid retained chats cursor" },
      invalid_retained_chat_query: { status: 400, message: "Invalid retained chats query" },
    },
    fallback: {
      status: 500,
      error: "retained_chats_failed",
      message: "Failed to read retained chat history",
    },
  });
}

export const retainedChatsRoutes = defineRoutes({
  "/api/retained-chats": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Browse and filter purged chats retained by the current account or shared workspace.",
    tags: ["retained-chats"],
    cliPath: "retained-chats",
    operations: {
      GET: {
        delegation: RETAINED_CHAT_LIST_DELEGATION,
        partialResults: { header: "X-Clanky-Partial" },
        querySchema: RetainedChatsQuerySchema,
        responseSchema: RetainedChatsPageSchema,
        automation: { policy: "read" },
      },
    },
    async GET(req) {
      const parsed = RetainedChatsQuerySchema.safeParse(Object.fromEntries(new URL(req.url).searchParams));
      if (!parsed.success) {
        log.warn("Invalid retained chats list query");
        return errorResponse("invalid_retained_chat_query", "Invalid retained chats query parameters.", 400);
      }
      try {
        return Response.json(await retainedChatService.list(parsed.data));
      } catch (error) {
        return retainedChatError(error);
      }
    },
  },
  "/api/retained-chats/search": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Search purged retained chat titles and message text with contextual snippets.",
    tags: ["retained-chats"],
    cliPath: "retained-chats/search",
    operations: {
      GET: {
        delegation: RETAINED_CHAT_SEARCH_DELEGATION,
        partialResults: { header: "X-Clanky-Partial" },
        querySchema: RetainedChatSearchQuerySchema,
        responseSchema: RetainedChatSearchPageSchema,
        automation: { policy: "read" },
      },
    },
    async GET(req) {
      const parsed = RetainedChatSearchQuerySchema.safeParse(Object.fromEntries(new URL(req.url).searchParams));
      if (!parsed.success) {
        log.warn("Invalid retained chats search query");
        return errorResponse("invalid_retained_chat_query", "Provide a search query 'q' and valid filter parameters.", 400);
      }
      try {
        return Response.json(await retainedChatService.search(parsed.data));
      } catch (error) {
        return retainedChatError(error);
      }
    },
  },
  "/api/retained-chats/:id": {
    delegation: workspaceOperation("retained-chat"),
    auth: "user",
    sameOrigin: "mutations",
    description: "Read metadata, retained child chats, and native subagent threads for one purged chat.",
    tags: ["retained-chats"],
    cliPath: "retained-chats/:id",
    operations: {
      GET: {
        querySchema: RetainedChatDetailQuerySchema,
        responseSchema: RetainedChatDetailSchema,
        automation: { policy: "read" },
      },
    },
    async GET(req, ctx) {
      const parsed = RetainedChatDetailQuerySchema.safeParse(Object.fromEntries(new URL(req.url).searchParams));
      if (!parsed.success) {
        return errorResponse("invalid_retained_chat_query", "Invalid retained chat query parameters.", 400);
      }
      try {
        const detail = await retainedChatService.getDetail(ctx.params["id"]!, parsed.data);
        if (!detail) {
          return errorResponse("retained_chat_not_found", "Retained chat not found", 404);
        }
        return Response.json(detail);
      } catch (error) {
        return retainedChatError(error);
      }
    },
  },
  "/api/retained-chats/:id/entries": {
    delegation: workspaceOperation("retained-chat"),
    auth: "user",
    sameOrigin: "mutations",
    description: "Paginate retained message text and tool headers for a purged chat or one of its native subagents.",
    tags: ["retained-chats"],
    cliPath: "retained-chats/:id/entries",
    operations: {
      GET: {
        querySchema: RetainedChatEntriesQuerySchema,
        responseSchema: RetainedChatEntriesPageSchema,
        automation: { policy: "read" },
      },
    },
    async GET(req, ctx) {
      const parsed = RetainedChatEntriesQuerySchema.safeParse(Object.fromEntries(new URL(req.url).searchParams));
      if (!parsed.success) {
        return errorResponse("invalid_retained_chat_query", "Invalid retained chat entries query parameters.", 400);
      }
      try {
        const page = await retainedChatService.listEntries(ctx.params["id"]!, parsed.data);
        if (!page) {
          return errorResponse("retained_chat_not_found", "Retained chat not found", 404);
        }
        return Response.json(page);
      } catch (error) {
        return retainedChatError(error);
      }
    },
  },
  "/api/retained-chats/:id/turns": {
    delegation: workspaceOperation("retained-chat"),
    auth: "user",
    sameOrigin: "mutations",
    description: "Paginate per-turn timing, model, outcome, tool count, and usage statistics for a purged chat.",
    tags: ["retained-chats"],
    cliPath: "retained-chats/:id/turns",
    operations: {
      GET: {
        querySchema: RetainedChatTurnsQuerySchema,
        responseSchema: RetainedChatTurnsPageSchema,
        automation: { policy: "read" },
      },
    },
    async GET(req, ctx) {
      const parsed = RetainedChatTurnsQuerySchema.safeParse(Object.fromEntries(new URL(req.url).searchParams));
      if (!parsed.success) {
        return errorResponse("invalid_retained_chat_query", "Invalid retained chat turns query parameters.", 400);
      }
      try {
        const page = await retainedChatService.listTurns(ctx.params["id"]!, parsed.data);
        if (!page) {
          return errorResponse("retained_chat_not_found", "Retained chat not found", 404);
        }
        return Response.json(page);
      } catch (error) {
        return retainedChatError(error);
      }
    },
  },
});
