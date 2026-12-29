/**
 * Public, owner-scoped standalone chat recovery and permanent deletion.
 */
import { defineRoutes } from "@/platform/server";
import { createLogger } from "@pablozaiden/webapp/server";
import { ChatTrashPageSchema, ChatTrashQuerySchema, EmptyChatTrashResponseSchema, PurgeChatTrashRequestSchema } from "@/contracts/schemas/chat-trash";
import { chatManager } from "../core/chat-manager";
import { getTranscriptAttachment } from "../core/transcript-attachment-service";
import { getTranscriptSnapshotEtag } from "../core/transcript-service";
import { isDomainError } from "../domain/domain-error";
import { executionAutomation } from "./execution-automation";
import { domainErrorResponse, errorResponse, internalErrorResponse, successResponse } from "./helpers";
import { TranscriptSnapshotQuerySchema } from "./route-schemas";
import {
  parseTranscriptSnapshotOptions,
  transcriptAttachmentResponse,
  transcriptSnapshotErrorResponse,
  transcriptSnapshotResponse,
} from "./transcript-snapshot";
import { parseAndValidate } from "./validation";
import { workspaceOperation } from "./workspace-delegation";

const log = createLogger("api:trash");

function trashError(error: unknown): Response {
  const known = isDomainError(error) && [
    "trashed_chat_not_found", "trash_cleanup_failed", "repository_group_in_use", "invalid_trash_cursor",
  ].includes(error.code);
  if (known && error.code !== "trash_cleanup_failed") log.warn("Trash operation failed", { code: error.code });
  else log.error("Trash operation failed", { error: String(error) });
  return domainErrorResponse(error, {
    mappings: {
      trashed_chat_not_found: { status: 404, message: "Chat not found in Trash" },
      trash_cleanup_failed: { status: 503, message: "External cleanup failed. The chat remains in Trash; try again when its host is available." },
      repository_group_in_use: { status: 409, error: "trash_worktree_in_use", message: "Other chats share this directory. Permanently delete them before deleting this chat." },
      invalid_trash_cursor: { status: 400, message: "Invalid Trash cursor" },
    },
    fallback: { status: 500, error: "trash_operation_failed", message: "Trash operation failed" },
  });
}

export const trashRoutes = defineRoutes({
  "/api/trash": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Standalone chats in the current user's Trash.",
    tags: ["trash"],
    cliPath: "trash",
    operations: {
      GET: {
        delegation: { ...workspaceOperation("chat", { collection: true }), action: "trash-list" },
        partialResults: { header: "X-Clanky-Partial" },
        querySchema: ChatTrashQuerySchema, responseSchema: ChatTrashPageSchema, automation: { policy: "read" },
      },
      DELETE: {
        requestSchema: PurgeChatTrashRequestSchema,
        responseSchema: EmptyChatTrashResponseSchema,
        automation: {
          policy: "confirm", reason: "Permanently deletes chats in this instance's Trash, including hidden private chats.",
        },
      },
    },
    async GET(req) {
      const parsed = ChatTrashQuerySchema.safeParse(Object.fromEntries(new URL(req.url).searchParams));
      if (!parsed.success) {
        log.warn("Invalid Trash query");
        return errorResponse("invalid_trash_query", "Use a limit between 1 and 100 and a valid cursor.", 400);
      }
      try {
        return Response.json(await chatManager.listTrash(parsed.data));
      } catch (error) {
        return trashError(error);
      }
    },
    async DELETE(req) {
      const parsed = await parseAndValidate(PurgeChatTrashRequestSchema, req, { allowEmptyBody: true });
      if (!parsed.success) return parsed.response;
      try {
        const result = await chatManager.emptyTrash({ ...parsed.data, bestEffort: true });
        return Response.json({ success: result.failedCount === 0, ...result });
      } catch (error) {
        return trashError(error);
      }
    },
  },
  "/api/trash/:id/snapshot": {
    delegation: workspaceOperation("chat"),
    auth: "user",
    sameOrigin: "mutations",
    description: "Read the read-only transcript snapshot of a chat in Trash.",
    tags: ["trash"],
    cliPath: "trash/:id/snapshot",
    operations: {
      GET: {
        description: "Read a trashed chat transcript; use before to load an older response page.",
        requestSchema: undefined,
        querySchema: TranscriptSnapshotQuerySchema,
        automation: { policy: "read", hiddenQuery: ["full", "since"] },
      },
    },
    async GET(req, ctx) {
      const options = parseTranscriptSnapshotOptions(req);
      if (options instanceof Response) {
        return options;
      }
      const chatId = ctx.params["id"]!;
      try {
        const ifNoneMatch = req.headers.get("If-None-Match");
        if (ifNoneMatch) {
          const headerRevision = await chatManager.getTrashedChatSnapshotHeaderRevision(chatId, options);
          if (headerRevision !== null) {
            const etag = `"${headerRevision}"`;
            if (ifNoneMatch === etag || ifNoneMatch === headerRevision) {
              return new Response(null, {
                status: 304,
                headers: new Headers({ "Cache-Control": "private, no-cache", ETag: etag }),
              });
            }
          }
        }
        const snapshot = await chatManager.getTrashedChatSnapshot(chatId, options);
        if (!snapshot) {
          return errorResponse("trashed_chat_not_found", "Chat not found in Trash", 404);
        }
        const revision = getTranscriptSnapshotEtag(
          snapshot.transcript.revision,
          {
            config: snapshot.config,
            state: snapshot.state,
            origin: snapshot.origin,
            isPrivate: snapshot.isPrivate,
            deletedAt: snapshot.deletedAt,
            expiresAt: snapshot.expiresAt,
          },
          options,
        );
        return transcriptSnapshotResponse(req, snapshot, revision, `/api/trash/${encodeURIComponent(chatId)}`);
      } catch (error) {
        const snapshotError = transcriptSnapshotErrorResponse(error);
        if (snapshotError) {
          return snapshotError;
        }
        log.error("Failed to load trashed chat snapshot", { chatId, error: String(error) });
        return internalErrorResponse(error, {
          error: "snapshot_failed",
          message: "Failed to load trashed chat snapshot",
          status: 500,
        }, undefined, "chats");
      }
    },
  },
  "/api/trash/:id/tool-calls/:toolCallId": {
    delegation: workspaceOperation("chat"),
    auth: "user",
    sameOrigin: "mutations",
    description: "Read the full details for one tool call in a trashed chat.",
    tags: ["trash"],
    cliPath: "trash/:id/tool-calls/:toolCallId",
    operations: {
      GET: { requestSchema: undefined, querySchema: undefined, automation: { policy: "read" } },
    },
    async GET(_req, ctx) {
      const toolCall = await chatManager.getTrashedChatToolCall(
        ctx.params["id"]!,
        ctx.params["toolCallId"]!,
      );
      if (!toolCall) {
        return errorResponse("not_found", "Tool call not found", 404);
      }
      return Response.json(toolCall);
    },
  },
  "/api/trash/:id/messages/:messageId/attachments/:attachmentId": {
    delegation: workspaceOperation("chat"),
    auth: "user",
    sameOrigin: "mutations",
    description: "Read one original attachment from a chat in Trash; non-image files download without rendering.",
    tags: ["trash"],
    cliPath: "trash/:id/messages/:messageId/attachments/:attachmentId",
    operations: {
      GET: {
        requestSchema: undefined,
        querySchema: undefined,
        automation: executionAutomation("read", "Attachments require file delivery.", { responseFormat: "file" }),
      },
    },
    async GET(req, ctx) {
      ctx.server?.timeout(req, 0);
      try {
        return await transcriptAttachmentResponse(req, await getTranscriptAttachment(
          { kind: "trashed-chat", id: ctx.params["id"]! },
          ctx.params["messageId"]!,
          ctx.params["attachmentId"]!,
        ));
      } catch (error) {
        return internalErrorResponse(error, {
          error: "attachment_failed",
          message: "Failed to load attachment",
          status: 500,
        });
      }
    },
  },
  "/api/trash/:id/html-renders/:artifactId": {
    delegation: workspaceOperation("chat"),
    auth: "user",
    sameOrigin: "mutations",
    description: "Read one persistent HTML artifact from a chat in Trash.",
    tags: ["trash"],
    cliPath: "trash/:id/html-renders/:artifactId",
    operations: {
      GET: {
        requestSchema: undefined,
        querySchema: undefined,
        automation: executionAutomation("read", "HTML artifacts require file delivery.", { responseFormat: "file" }),
      },
    },
    async GET(_req, ctx) {
      try {
        const html = await chatManager.getTrashedChatHtmlRender(
          ctx.params["id"]!,
          ctx.params["artifactId"]!,
        );
        if (html === null) {
          return errorResponse("not_found", "HTML artifact not found", 404);
        }
        return new Response(html, {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Disposition": "attachment; filename=\"artifact.html\"",
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "sandbox allow-scripts allow-forms",
          },
        });
      } catch (error) {
        return internalErrorResponse(error, {
          error: "html_render_failed",
          message: "Failed to load HTML artifact",
          status: 500,
        });
      }
    },
  },
  "/api/trash/:id/restore": {
    delegation: workspaceOperation("chat"),
    auth: "user",
    sameOrigin: "mutations",
    description: "Restore a chat without automatically resuming its work.",
    tags: ["trash"],
    cliPath: "trash/:id/restore",
    operations: { POST: { automation: { policy: "write" } } },
    async POST(_req, ctx) {
      try {
        await chatManager.restoreChat(ctx.params["id"]!);
        return successResponse();
      } catch (error) {
        return trashError(error);
      }
    },
  },
  "/api/trash/:id": {
    delegation: workspaceOperation("chat"),
    auth: "user",
    sameOrigin: "mutations",
    description: "Remove one chat from Trash without erasing message text, tool headers or usage statistics.",
    tags: ["trash"],
    cliPath: "trash/:id",
    operations: {
      DELETE: {
        requestSchema: PurgeChatTrashRequestSchema,
        automation: {
          policy: "confirm", reason: "Permanently deletes the chat and its managed worktree.",
        },
      },
    },
    async DELETE(req, ctx) {
      const parsed = await parseAndValidate(PurgeChatTrashRequestSchema, req, { allowEmptyBody: true });
      if (!parsed.success) return parsed.response;
      try {
        const deleted = await chatManager.purgeTrashedChat(ctx.params["id"]!, { ...parsed.data, bestEffort: true });
        return deleted ? successResponse() : errorResponse("trashed_chat_not_found", "Chat not found in Trash", 404);
      } catch (error) {
        return trashError(error);
      }
    },
  },
});
