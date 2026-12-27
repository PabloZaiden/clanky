import {
  CancelAttachmentUploadRequestSchema,
  CompleteAttachmentUploadRequestSchema,
  CreateAttachmentUploadRequestSchema,
  UploadAttachmentChunkQuerySchema,
} from "@/contracts/schemas";
import { defineRoutes, type RouteContext } from "@/platform/server";
import { createLogger } from "@pablozaiden/webapp/server";
import { attachmentUploadService } from "../core/attachment-upload-service";
import { chatManager } from "../core/chat-manager";
import { loadAutomation } from "../persistence/automations";
import { workspaceAutomationUploadScope } from "../persistence/attachment-blobs";
import { executionAutomation } from "./execution-automation";
import { domainErrorResponse, errorResponse, requireWorkspace } from "./helpers";
import { parseAndValidate, validateRequest } from "./validation";
import { workspaceOperation } from "./workspace-delegation";

const log = createLogger("api:attachment-uploads");

type AttachmentUploadScopeKind = "chat" | "automation" | "workspace";

interface AttachmentUploadRouteConfig {
  scopeKind: AttachmentUploadScopeKind;
  basePath: string;
  tag: "chats" | "automations";
  policy: "chats" | "automations";
  ensureResourceExists: (resourceId: string) => Promise<Response | null>;
}

function mapAttachmentUploadError(
  error: unknown,
  policy: "chats" | "automations",
  fallbackError: string,
  fallbackMessage: string,
): Response {
  return domainErrorResponse(error, {
    policy,
    fallback: {
      error: fallbackError,
      message: fallbackMessage,
      status: 500,
    },
  });
}

function createAttachmentUploadRoutes(config: AttachmentUploadRouteConfig) {
  const delegation = workspaceOperation(config.scopeKind);
  const resourceLabel = config.scopeKind === "workspace" ? "workspace automation" : config.scopeKind;
  const target = (id: string) => config.scopeKind === "workspace"
    ? { scopeKind: "automation" as const, scopeId: workspaceAutomationUploadScope(id) }
    : { scopeKind: config.scopeKind, scopeId: id };

  return defineRoutes({
    [`${config.basePath}/attachments/upload`]: {
      auth: "user",
      sameOrigin: "mutations",
      delegation,
      description: `Create a staged ${resourceLabel} attachment upload session.`,
      tags: [config.tag],
      requestSchema: CreateAttachmentUploadRequestSchema,
      operations: {
        POST: {
          requestSchema: CreateAttachmentUploadRequestSchema,
          querySchema: undefined,
          automation: executionAutomation("write", `Creates a staged ${resourceLabel} attachment upload session.`),
        },
      },
      async POST(req: Request, ctx: RouteContext): Promise<Response> {
        const validation = await parseAndValidate(CreateAttachmentUploadRequestSchema, req);
        if (!validation.success) {
          return validation.response;
        }
        const resourceId = ctx.params["id"]!;
        try {
          const missing = await config.ensureResourceExists(resourceId);
          if (missing) return missing;
          const session = await attachmentUploadService.createUpload(
            target(resourceId),
            validation.data,
          );
          return Response.json({
            uploadId: session.uploadId,
            chunkSize: session.chunkSizeBytes,
            receivedBytes: session.bytesWritten,
            size: session.size,
          }, { status: 201 });
        } catch (error) {
          log.error(`Failed to create ${resourceLabel} attachment upload`, {
            resourceId,
            error: String(error),
          });
          return mapAttachmentUploadError(
            error,
            config.policy,
            "attachment_upload_create_failed",
            "Failed to create attachment upload.",
          );
        }
      },
    },

    [`${config.basePath}/attachments/upload/chunk`]: {
      auth: "user",
      sameOrigin: "mutations",
      delegation,
      description: `Append a raw binary chunk to a staged ${resourceLabel} attachment upload session.`,
      tags: [config.tag],
      querySchema: UploadAttachmentChunkQuerySchema,
      operations: {
        POST: {
          requestSchema: undefined,
          querySchema: UploadAttachmentChunkQuerySchema,
          automation: executionAutomation("write", `Appends raw bytes to a staged ${resourceLabel} attachment upload session.`, {
            requestFormat: "raw",
          }),
        },
      },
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
        const resourceId = ctx.params["id"]!;
        try {
          const missing = await config.ensureResourceExists(resourceId);
          if (missing) return missing;
          const result = await attachmentUploadService.uploadChunk(
            target(resourceId),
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
          log.error(`Failed to write ${resourceLabel} attachment upload chunk`, {
            resourceId,
            uploadId: validation.data.uploadId,
            error: String(error),
          });
          return mapAttachmentUploadError(
            error,
            config.policy,
            "attachment_upload_chunk_failed",
            "Failed to upload attachment chunk.",
          );
        }
      },
    },

    [`${config.basePath}/attachments/upload/complete`]: {
      auth: "user",
      sameOrigin: "mutations",
      delegation,
      description: `Finalize a staged ${resourceLabel} attachment upload session.`,
      tags: [config.tag],
      requestSchema: CompleteAttachmentUploadRequestSchema,
      operations: {
        POST: {
          requestSchema: CompleteAttachmentUploadRequestSchema,
          querySchema: undefined,
          automation: executionAutomation("write", `Finalizes a staged ${resourceLabel} attachment upload session.`),
        },
      },
      async POST(req: Request, ctx: RouteContext): Promise<Response> {
        const validation = await parseAndValidate(CompleteAttachmentUploadRequestSchema, req);
        if (!validation.success) {
          return validation.response;
        }
        ctx.server?.timeout(req, 0);
        const resourceId = ctx.params["id"]!;
        try {
          const missing = await config.ensureResourceExists(resourceId);
          if (missing) return missing;
          const completed = await attachmentUploadService.completeUpload(
            target(resourceId),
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
          log.error(`Failed to complete ${resourceLabel} attachment upload`, {
            resourceId,
            uploadId: validation.data.uploadId,
            error: String(error),
          });
          return mapAttachmentUploadError(
            error,
            config.policy,
            "attachment_upload_complete_failed",
            "Failed to finalize attachment upload.",
          );
        }
      },
    },

    [`${config.basePath}/attachments/upload/cancel`]: {
      auth: "user",
      sameOrigin: "mutations",
      delegation,
      description: `Cancel a staged ${resourceLabel} attachment upload session and delete its bytes.`,
      tags: [config.tag],
      requestSchema: CancelAttachmentUploadRequestSchema,
      operations: {
        POST: {
          requestSchema: CancelAttachmentUploadRequestSchema,
          querySchema: undefined,
          automation: executionAutomation("write", `Cancels a staged ${resourceLabel} attachment upload session.`),
        },
      },
      async POST(req: Request, ctx: RouteContext): Promise<Response> {
        const validation = await parseAndValidate(CancelAttachmentUploadRequestSchema, req);
        if (!validation.success) {
          return validation.response;
        }
        const resourceId = ctx.params["id"]!;
        try {
          const missing = await config.ensureResourceExists(resourceId);
          if (missing) return missing;
          const cancelled = await attachmentUploadService.cancelUpload(
            target(resourceId),
            validation.data.uploadId,
          );
          return Response.json({
            uploadId: validation.data.uploadId,
            cancelled,
          });
        } catch (error) {
          log.error(`Failed to cancel ${resourceLabel} attachment upload`, {
            resourceId,
            uploadId: validation.data.uploadId,
            error: String(error),
          });
          return mapAttachmentUploadError(
            error,
            config.policy,
            "attachment_upload_cancel_failed",
            "Failed to cancel attachment upload.",
          );
        }
      },
    },
  });
}

export const chatAttachmentUploadRoutes = createAttachmentUploadRoutes({
  scopeKind: "chat",
  basePath: "/api/chats/:id",
  tag: "chats",
  policy: "chats",
  async ensureResourceExists(chatId: string): Promise<Response | null> {
    const chat = await chatManager.getChatSummary(chatId);
    return chat ? null : errorResponse("not_found", "Chat not found", 404);
  },
});

export const automationAttachmentUploadRoutes = createAttachmentUploadRoutes({
  scopeKind: "automation",
  basePath: "/api/automations/:id",
  tag: "automations",
  policy: "automations",
  async ensureResourceExists(automationId: string): Promise<Response | null> {
    const automation = await loadAutomation(automationId);
    return automation ? null : errorResponse("automation_not_found", "Automation not found", 404);
  },
});

export const workspaceAutomationAttachmentUploadRoutes = createAttachmentUploadRoutes({
  scopeKind: "workspace",
  basePath: "/api/workspaces/:id/automations",
  tag: "automations",
  policy: "automations",
  async ensureResourceExists(workspaceId) {
    const workspace = await requireWorkspace(workspaceId);
    return workspace instanceof Response ? workspace : null;
  },
});
