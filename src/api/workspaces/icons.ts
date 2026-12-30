import { createHash } from "node:crypto";
import { defineRoutes } from "@/platform/server";
import { createLogger } from "@pablozaiden/webapp/server";
import { executionAutomation } from "../execution-automation";
import {
  WorkspaceIconCandidatesResponseSchema,
  WorkspaceIconCandidateQuerySchema,
  WorkspaceIconUrlRequestSchema,
} from "@/contracts/schemas";
import { WorkspaceIconSelectionRequestSchema } from "@/contracts/schemas/workspace";
import { DomainError, isDomainError } from "../../domain/domain-error";
import {
  fetchWorkspaceIconFromUrl,
  getWorkspaceIconContent,
  listWorkspaceIconCandidates,
  previewWorkspaceIconCandidate,
  removeWorkspaceIcon,
  selectWorkspaceIconCandidate,
  selectWorkspaceIconUrl,
  uploadWorkspaceIcon,
  WORKSPACE_ICON_MULTIPART_BODY_LIMIT,
} from "../../core/workspace-icon-service";
import {
  domainErrorResponse,
  errorResponse,
  requireWorkspace,
} from "../helpers";
import { parseAndValidate } from "../validation";
import { workspaceOperation, workspaceAdministrationOperation, workspacePresentationOperation } from "../workspace-delegation";
import { publishWorkspaceChanged } from "./realtime";

const log = createLogger("api:workspace-icons");

function workspaceIconErrorResponse(
  error: unknown,
  fallback: { error: string; message: string },
): Response {
  return domainErrorResponse(error, {
    policy: "workspaces",
    fallback: { ...fallback, status: 500 },
  });
}

function reportWorkspaceIconFailure(
  operation: string,
  workspaceId: string,
  error: unknown,
  fallback: { error: string; message: string },
): Response {
  const response = workspaceIconErrorResponse(error, fallback);
  const context = {
    workspaceId,
    status: response.status,
    ...(isDomainError(error) ? { errorCode: error.code } : { error: String(error) }),
  };
  if (response.status >= 500) {
    log.error(`Failed to ${operation} workspace icon`, context);
  } else {
    log.warn(`Rejected workspace icon ${operation}`, context);
  }
  return response;
}

function computeIconEtag(mimeType: string, content: Uint8Array): string {
  const digest = createHash("sha256")
    .update(mimeType)
    .update("\0")
    .update(content)
    .digest("base64url");
  return `"${digest}"`;
}

function matchesIfNoneMatch(headerValue: string | null, etag: string): boolean {
  if (!headerValue) return false;
  const trimmed = headerValue.trim();
  if (trimmed === "*") return true;
  const normalizedTarget = etag.replace(/^W\//, "");
  return trimmed.split(",").some((candidate) => (
    candidate.trim().replace(/^W\//, "") === normalizedTarget
  ));
}

function imageHeaders(
  mimeType: string,
  cacheControl: string,
  etag?: string,
): Record<string, string> {
  return {
    "Cache-Control": cacheControl,
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
    ...(etag ? { ETag: etag } : {}),
    ...(mimeType === "image/svg+xml" ? {
      "Content-Security-Policy": "sandbox; script-src 'none'; frame-ancestors 'none'",
    } : {}),
  };
}

function imageResponse(
  content: Uint8Array,
  mimeType: string,
  cacheControl: string,
  etag?: string,
): Response {
  const body = content.buffer.slice(
    content.byteOffset,
    content.byteOffset + content.byteLength,
  ) as ArrayBuffer;
  return new Response(body, {
    headers: {
      ...imageHeaders(mimeType, cacheControl, etag),
      "Content-Length": String(content.byteLength),
      "Content-Type": mimeType,
    },
  });
}

async function readRequestBodyWithLimit(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array> {
  if (!request.body) {
    throw new DomainError("workspace_icon_invalid", "The icon upload is empty.");
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const abort = (): void => {
    void reader.cancel().catch(() => {
      // The request is already aborted, so there is no response to recover.
    });
  };
  request.signal.addEventListener("abort", abort, { once: true });
  try {
    while (true) {
      if (request.signal.aborted) {
        throw new DOMException("The icon upload was aborted.", "AbortError");
      }
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {
          // Keep the size violation as the authoritative error.
        });
        throw new DomainError(
          "workspace_icon_too_large",
          "Workspace icons must be 4 MB or smaller.",
        );
      }
      chunks.push(value);
    }
  } finally {
    request.signal.removeEventListener("abort", abort);
    reader.releaseLock();
  }

  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function workspaceIdFromContext(ctx: { params: Record<string, string | undefined> }): string {
  return ctx.params["id"]!;
}

export const workspaceIconRoutes = defineRoutes({
  "/api/workspaces/:id/icon": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Read, select, or remove the private icon for a workspace.",
    requestSchema: WorkspaceIconSelectionRequestSchema,
    operations: {
      GET: { delegation: workspaceOperation("workspace"), requestSchema: undefined, automation: { policy: "read", execution: { policy: "read", responseFormat: "file" } } },
      PUT: {
        delegation: workspacePresentationOperation(),
        description: "Save a workspace icon from a repository path or a public HTTP(S) URL.",
        automation: { policy: "write" },
      },
      DELETE: {
        delegation: workspacePresentationOperation(),
        description: "Restore the default workspace icon.",
        requestSchema: undefined,
        automation: { policy: "write" },
      },
    },
    async GET(req: Request, ctx) {
      const workspaceResult = await requireWorkspace(workspaceIdFromContext(ctx));
      if (workspaceResult instanceof Response) {
        return workspaceResult;
      }
      try {
        const icon = await getWorkspaceIconContent(workspaceResult.id);
        if (!icon) {
          return errorResponse(
            "workspace_icon_not_found",
            "This workspace does not have an icon.",
            404,
          );
        }
        const etag = computeIconEtag(icon.mimeType, icon.content);
        const cacheControl = "private, no-cache";
        if (matchesIfNoneMatch(req.headers.get("If-None-Match"), etag)) {
          return new Response(null, {
            status: 304,
            headers: imageHeaders(icon.mimeType, cacheControl, etag),
          });
        }
        return imageResponse(icon.content, icon.mimeType, cacheControl, etag);
      } catch (error) {
        return reportWorkspaceIconFailure("read", workspaceResult.id, error, {
          error: "workspace_icon_read_failed",
          message: "Failed to read workspace icon.",
        });
      }
    },

    async PUT(req: Request, ctx) {
      const workspaceResult = await requireWorkspace(workspaceIdFromContext(ctx));
      if (workspaceResult instanceof Response) {
        return workspaceResult;
      }
      const parsed = await parseAndValidate(WorkspaceIconSelectionRequestSchema, req);
      if (!parsed.success) {
        return parsed.response;
      }
      try {
        const metadata = "url" in parsed.data
          ? await selectWorkspaceIconUrl(workspaceResult, parsed.data.url, req.signal)
          : await selectWorkspaceIconCandidate(workspaceResult, parsed.data.path, req.signal);
        publishWorkspaceChanged(ctx, workspaceResult.id);
        return Response.json({ workspaceIcon: metadata });
      } catch (error) {
        return reportWorkspaceIconFailure("select", workspaceResult.id, error, {
          error: "workspace_icon_selection_failed",
          message: "Failed to select workspace icon.",
        });
      }
    },

    async DELETE(_req: Request, ctx) {
      const workspaceResult = await requireWorkspace(workspaceIdFromContext(ctx));
      if (workspaceResult instanceof Response) {
        return workspaceResult;
      }
      try {
        await removeWorkspaceIcon(workspaceResult.id);
        publishWorkspaceChanged(ctx, workspaceResult.id);
        return Response.json({ success: true });
      } catch (error) {
        return reportWorkspaceIconFailure("remove", workspaceResult.id, error, {
          error: "workspace_icon_remove_failed",
          message: "Failed to remove workspace icon.",
        });
      }
    },
  },

  "/api/workspaces/:id/icon-upload": {
    delegation: workspaceAdministrationOperation(),
    auth: "user",
    sameOrigin: "mutations",
    description: "Upload a private SVG, PNG, or ICO icon for a workspace.",
    operations: {
      POST: { automation: executionAutomation("confirm", "Uploads a new workspace icon.", { requestFormat: "raw" }) },
    },
    async POST(req: Request, ctx) {
      const workspaceResult = await requireWorkspace(workspaceIdFromContext(ctx));
      if (workspaceResult instanceof Response) {
        return workspaceResult;
      }
      const contentType = req.headers.get("content-type") ?? "";
      if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
        return errorResponse("workspace_icon_invalid", "Upload an SVG, PNG, or ICO file.", 400);
      }

      let form: FormData;
      try {
        const body = await readRequestBodyWithLimit(req, WORKSPACE_ICON_MULTIPART_BODY_LIMIT);
        form = await new Response(body.buffer as ArrayBuffer, {
          headers: { "Content-Type": contentType },
        }).formData();
      } catch (error) {
        if (
          req.signal.aborted
          || error instanceof DOMException && error.name === "AbortError"
        ) {
          throw error;
        }
        if (isDomainError(error)) {
          return reportWorkspaceIconFailure("upload", workspaceResult.id, error, {
            error: "workspace_icon_upload_failed",
            message: "Failed to upload workspace icon.",
          });
        }
        return errorResponse("workspace_icon_invalid", "Upload an SVG, PNG, or ICO file.", 400);
      }

      const entries: [string, unknown][] = [...form.entries()];
      const [key, iconFile] = entries[0] ?? [];
      if (entries.length !== 1 || key !== "icon" || !(iconFile instanceof File)) {
        return errorResponse("workspace_icon_invalid", "Upload one SVG, PNG, or ICO file.", 400);
      }

      try {
        const metadata = await uploadWorkspaceIcon(
          workspaceResult,
          iconFile.name,
          iconFile.type,
          new Uint8Array(await iconFile.arrayBuffer()),
        );
        publishWorkspaceChanged(ctx, workspaceResult.id);
        return Response.json({ workspaceIcon: metadata });
      } catch (error) {
        return reportWorkspaceIconFailure("upload", workspaceResult.id, error, {
          error: "workspace_icon_upload_failed",
          message: "Failed to upload workspace icon.",
        });
      }
    },
  },

  "/api/workspaces/:id/icon-candidates": {
    delegation: workspacePresentationOperation(),
    auth: "user",
    sameOrigin: "mutations",
    description: "Find workspace SVG, PNG, and ICO files available in a Git repository.",
    responseSchema: WorkspaceIconCandidatesResponseSchema,
    operations: {
      GET: { requestSchema: undefined, querySchema: undefined, automation: { policy: "read" } },
    },
    async GET(req: Request, ctx) {
      const workspaceResult = await requireWorkspace(workspaceIdFromContext(ctx));
      if (workspaceResult instanceof Response) {
        return workspaceResult;
      }
      try {
        return Response.json(await listWorkspaceIconCandidates(workspaceResult, req.signal));
      } catch (error) {
        return reportWorkspaceIconFailure("discover", workspaceResult.id, error, {
          error: "workspace_icon_discovery_failed",
          message: "Failed to discover workspace icon candidates.",
        });
      }
    },
  },

  "/api/workspaces/:id/icon-candidate-preview": {
    delegation: workspaceAdministrationOperation(),
    auth: "user",
    sameOrigin: "mutations",
    description: "Preview a validated icon candidate from a workspace Git repository.",
    querySchema: WorkspaceIconCandidateQuerySchema,
    operations: {
      GET: { automation: executionAutomation("read", "Icon preview bytes require file delivery.", { responseFormat: "file" }) },
    },
    async GET(req: Request, ctx) {
      const workspaceResult = await requireWorkspace(workspaceIdFromContext(ctx));
      if (workspaceResult instanceof Response) {
        return workspaceResult;
      }
      const query = WorkspaceIconCandidateQuerySchema.safeParse({
        path: new URL(req.url).searchParams.get("path"),
      });
      if (!query.success) {
        return errorResponse("validation_failed", "A valid icon candidate path is required.", 400);
      }
      try {
        const icon = await previewWorkspaceIconCandidate(
          workspaceResult,
          query.data.path,
          req.signal,
        );
        return imageResponse(icon.content, icon.mimeType, "no-store");
      } catch (error) {
        return reportWorkspaceIconFailure("preview", workspaceResult.id, error, {
          error: "workspace_icon_preview_failed",
          message: "Failed to preview workspace icon candidate.",
        });
      }
    },
  },

  "/api/workspaces/:id/icon-url-import": {
    delegation: workspaceAdministrationOperation(),
    auth: "user",
    sameOrigin: "mutations",
    description: "Fetch and validate a public SVG, PNG, or ICO icon URL for preview.",
    requestSchema: WorkspaceIconUrlRequestSchema,
    operations: {
      POST: { automation: { policy: "write" } },
    },
    async POST(req: Request, ctx) {
      const workspaceResult = await requireWorkspace(workspaceIdFromContext(ctx));
      if (workspaceResult instanceof Response) {
        return workspaceResult;
      }
      const parsed = await parseAndValidate(WorkspaceIconUrlRequestSchema, req);
      if (!parsed.success) {
        return parsed.response;
      }
      try {
        const icon = await fetchWorkspaceIconFromUrl(parsed.data.url, req.signal);
        return imageResponse(icon.content, icon.mimeType, "no-store");
      } catch (error) {
        if (req.signal.aborted) {
          throw error;
        }
        return reportWorkspaceIconFailure("import", workspaceResult.id, error, {
          error: "workspace_icon_url_fetch_failed",
          message: "Unable to retrieve an icon from the supplied URL.",
        });
      }
    },
  },
});
