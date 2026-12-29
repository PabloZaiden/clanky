import {
  CancelAttachmentUploadRequestSchema,
  CompleteAttachmentUploadRequestSchema,
  CreateAttachmentUploadRequestSchema,
  CreateHomeDispatchRequestSchema,
  ResolveHomeDispatchChoiceRequestSchema,
  UploadAttachmentChunkQuerySchema,
} from "@/contracts/schemas";
import { defineRoutes, type RouteContext } from "@/platform/server";
import { createLogger } from "@pablozaiden/webapp/server";
import { requireCurrentUserId } from "../context/user-context";
import { attachmentUploadService } from "../core/attachment-upload-service";
import { homeDispatchService } from "../core/home-dispatch-service";
import { domainErrorResponse, errorResponse } from "./helpers";
import { excludeFromAllAutomation } from "./execution-automation";
import { parseAndValidate, validateRequest } from "./validation";

const log = createLogger("api:home-dispatches");

const HOME_DISPATCH_AUTOMATION_EXCLUSION = excludeFromAllAutomation(
  "human-only",
  "Home auto-routing is reserved for direct Home composer interactions and cannot be invoked recursively by agents.",
);

function mapHomeDispatchError(
  error: unknown,
  fallbackError: string,
  fallbackMessage: string,
): Response {
  return domainErrorResponse(error, {
    policy: "home-dispatches",
    fallback: {
      error: fallbackError,
      message: fallbackMessage,
      status: 500,
    },
  });
}

function homeDispatchUploadTarget() {
  return {
    scopeKind: "home_dispatch" as const,
    scopeId: requireCurrentUserId(),
  };
}

export const homeDispatchesRoutes = defineRoutes({
  "/api/home-dispatches": {
    auth: "user",
    sameOrigin: "mutations",
    description: "List active Home dispatches or start a new auto-routed Home dispatch.",
    tags: ["home-dispatches"],
    automation: HOME_DISPATCH_AUTOMATION_EXCLUSION,
    requestSchema: CreateHomeDispatchRequestSchema,
    async GET(): Promise<Response> {
      try {
        const dispatches = await homeDispatchService.listDispatches();
        return Response.json({ dispatches });
      } catch (error) {
        log.error("Failed to list Home dispatches", { error: String(error) });
        return mapHomeDispatchError(
          error,
          "home_dispatch_list_failed",
          "Failed to load Home dispatches.",
        );
      }
    },
    async POST(req: Request): Promise<Response> {
      const validation = await parseAndValidate(CreateHomeDispatchRequestSchema, req);
      if (!validation.success) {
        return validation.response;
      }
      try {
        const dispatch = await homeDispatchService.createDispatch(validation.data);
        return Response.json({ dispatch }, { status: 201 });
      } catch (error) {
        log.error("Failed to create Home dispatch", { error: String(error) });
        return mapHomeDispatchError(
          error,
          "home_dispatch_create_failed",
          "Failed to start Home routing.",
        );
      }
    },
  },

  "/api/home-dispatches/attachments/upload": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Create a staged Home dispatch attachment upload session.",
    tags: ["home-dispatches"],
    automation: HOME_DISPATCH_AUTOMATION_EXCLUSION,
    requestSchema: CreateAttachmentUploadRequestSchema,
    async POST(req: Request): Promise<Response> {
      const validation = await parseAndValidate(CreateAttachmentUploadRequestSchema, req);
      if (!validation.success) {
        return validation.response;
      }
      try {
        const session = await attachmentUploadService.createUpload(
          homeDispatchUploadTarget(),
          validation.data,
        );
        return Response.json({
          uploadId: session.uploadId,
          chunkSize: session.chunkSizeBytes,
          receivedBytes: session.bytesWritten,
          size: session.size,
        }, { status: 201 });
      } catch (error) {
        log.error("Failed to create Home dispatch attachment upload", { error: String(error) });
        return mapHomeDispatchError(
          error,
          "attachment_upload_create_failed",
          "Failed to create attachment upload.",
        );
      }
    },
  },

  "/api/home-dispatches/attachments/upload/chunk": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Append a raw binary chunk to a staged Home dispatch attachment upload session.",
    tags: ["home-dispatches"],
    automation: HOME_DISPATCH_AUTOMATION_EXCLUSION,
    querySchema: UploadAttachmentChunkQuerySchema,
    async POST(req: Request, ctx: RouteContext): Promise<Response> {
      const validation = validateRequest(
        UploadAttachmentChunkQuerySchema,
        Object.fromEntries(new URL(req.url).searchParams.entries()),
      );
      if (!validation.success) {
        return validation.response;
      }
      if (!req.body) {
        return errorResponse("invalid_upload_chunk", "Upload chunk body is required", 400);
      }
      ctx.server?.timeout(req, 0);
      try {
        const result = await attachmentUploadService.uploadChunk(
          homeDispatchUploadTarget(),
          validation.data.uploadId,
          validation.data.offset,
          req.body,
          { signal: req.signal },
        );
        return Response.json({
          uploadId: validation.data.uploadId,
          bytesWritten: result.bytesWritten,
          receivedBytes: result.nextOffset,
          nextOffset: result.nextOffset,
        });
      } catch (error) {
        log.error("Failed to upload Home dispatch attachment chunk", { error: String(error) });
        return mapHomeDispatchError(
          error,
          "attachment_upload_chunk_failed",
          "Failed to upload attachment chunk.",
        );
      }
    },
  },

  "/api/home-dispatches/attachments/upload/complete": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Finalize a staged Home dispatch attachment upload session.",
    tags: ["home-dispatches"],
    automation: HOME_DISPATCH_AUTOMATION_EXCLUSION,
    requestSchema: CompleteAttachmentUploadRequestSchema,
    async POST(req: Request): Promise<Response> {
      const validation = await parseAndValidate(CompleteAttachmentUploadRequestSchema, req);
      if (!validation.success) {
        return validation.response;
      }
      try {
        const completed = await attachmentUploadService.completeUpload(
          homeDispatchUploadTarget(),
          validation.data.uploadId,
        );
        return Response.json({
          attachment: {
            id: crypto.randomUUID(),
            blobId: completed.blobId,
            filename: completed.filename,
            mimeType: completed.mimeType,
            size: completed.size,
          },
        });
      } catch (error) {
        log.error("Failed to complete Home dispatch attachment upload", { error: String(error) });
        return mapHomeDispatchError(
          error,
          "attachment_upload_complete_failed",
          "Failed to finalize attachment upload.",
        );
      }
    },
  },

  "/api/home-dispatches/attachments/upload/cancel": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Cancel a staged Home dispatch attachment upload session.",
    tags: ["home-dispatches"],
    automation: HOME_DISPATCH_AUTOMATION_EXCLUSION,
    requestSchema: CancelAttachmentUploadRequestSchema,
    async POST(req: Request): Promise<Response> {
      const validation = await parseAndValidate(CancelAttachmentUploadRequestSchema, req);
      if (!validation.success) {
        return validation.response;
      }
      try {
        const cancelled = await attachmentUploadService.cancelUpload(
          homeDispatchUploadTarget(),
          validation.data.uploadId,
        );
        return Response.json({ cancelled });
      } catch (error) {
        log.error("Failed to cancel Home dispatch attachment upload", { error: String(error) });
        return mapHomeDispatchError(
          error,
          "attachment_upload_cancel_failed",
          "Failed to cancel attachment upload.",
        );
      }
    },
  },

  "/api/home-dispatches/:id": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Read or dismiss a Home dispatch.",
    tags: ["home-dispatches"],
    automation: HOME_DISPATCH_AUTOMATION_EXCLUSION,
    async GET(_req: Request, ctx: RouteContext): Promise<Response> {
      try {
        const dispatch = await homeDispatchService.getDispatch(ctx.params["id"]!);
        if (!dispatch) {
          return errorResponse("home_dispatch_not_found", "Home dispatch not found", 404);
        }
        return Response.json({ dispatch });
      } catch (error) {
        log.error("Failed to read Home dispatch", { error: String(error) });
        return mapHomeDispatchError(
          error,
          "home_dispatch_read_failed",
          "Failed to read Home dispatch.",
        );
      }
    },
    async DELETE(_req: Request, ctx: RouteContext): Promise<Response> {
      try {
        const deleted = await homeDispatchService.dismissDispatch(ctx.params["id"]!);
        if (!deleted) {
          return errorResponse("home_dispatch_not_found", "Home dispatch not found", 404);
        }
        return Response.json({ dismissed: true });
      } catch (error) {
        log.error("Failed to dismiss Home dispatch", { error: String(error) });
        return mapHomeDispatchError(
          error,
          "home_dispatch_dismiss_failed",
          "Failed to dismiss Home dispatch.",
        );
      }
    },
  },

  "/api/home-dispatches/:id/choose-workspace": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Resolve a pending workspace disambiguation for a Home dispatch.",
    tags: ["home-dispatches"],
    automation: HOME_DISPATCH_AUTOMATION_EXCLUSION,
    requestSchema: ResolveHomeDispatchChoiceRequestSchema,
    async POST(req: Request, ctx: RouteContext): Promise<Response> {
      const validation = await parseAndValidate(ResolveHomeDispatchChoiceRequestSchema, req);
      if (!validation.success) {
        return validation.response;
      }
      try {
        const dispatch = await homeDispatchService.resolveWorkspaceChoice(
          ctx.params["id"]!,
          validation.data.workspaceIds,
          validation.data.choiceId,
        );
        return Response.json({ dispatch });
      } catch (error) {
        log.error("Failed to resolve Home dispatch workspace choice", { error: String(error) });
        return mapHomeDispatchError(
          error,
          "home_dispatch_choose_failed",
          "Failed to send to selected workspace.",
        );
      }
    },
  },

  "/api/home-dispatches/:id/retry": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Retry a failed Home dispatch.",
    tags: ["home-dispatches"],
    automation: HOME_DISPATCH_AUTOMATION_EXCLUSION,
    async POST(_req: Request, ctx: RouteContext): Promise<Response> {
      try {
        const dispatch = await homeDispatchService.retryDispatch(ctx.params["id"]!);
        return Response.json({ dispatch });
      } catch (error) {
        log.error("Failed to retry Home dispatch", { error: String(error) });
        return mapHomeDispatchError(
          error,
          "home_dispatch_retry_failed",
          "Failed to retry Home routing.",
        );
      }
    },
  },

  "/api/home-dispatches/:id/fallback-quick-chat": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Send a failed or pending Home dispatch directly to Quick Chat.",
    tags: ["home-dispatches"],
    automation: HOME_DISPATCH_AUTOMATION_EXCLUSION,
    async POST(_req: Request, ctx: RouteContext): Promise<Response> {
      try {
        const dispatch = await homeDispatchService.fallbackToQuickChat(ctx.params["id"]!);
        return Response.json({ dispatch });
      } catch (error) {
        log.error("Failed to send Home dispatch to Quick Chat", { error: String(error) });
        return mapHomeDispatchError(
          error,
          "home_dispatch_fallback_failed",
          "Failed to send to Quick Chat.",
        );
      }
    },
  },

  "/api/home-dispatches/:id/cancel": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Cancel an in-flight or pending Home dispatch.",
    tags: ["home-dispatches"],
    automation: HOME_DISPATCH_AUTOMATION_EXCLUSION,
    async POST(_req: Request, ctx: RouteContext): Promise<Response> {
      try {
        const dispatch = await homeDispatchService.cancelDispatch(ctx.params["id"]!);
        return Response.json({ dispatch });
      } catch (error) {
        log.error("Failed to cancel Home dispatch", { error: String(error) });
        return mapHomeDispatchError(
          error,
          "home_dispatch_cancel_failed",
          "Failed to cancel Home dispatch.",
        );
      }
    },
  },
});
