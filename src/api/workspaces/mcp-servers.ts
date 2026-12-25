/**
 * Workspace-scoped MCP server (remote HTTP and local stdio) management and OAuth routes.
 *
 * All configuration, credentials, and OAuth transactions are strictly scoped
 * to a single workspace. Outbound discovery, token exchange, and verification
 * execute on the workspace's execution host.
 */

import { defineRoutes, readRuntimeConfig } from "@/platform/server";
import { createLogger, getRequestOriginInfo } from "@pablozaiden/webapp/server";
import {
  CompleteWorkspaceMcpOAuthRequestSchema,
  CreateWorkspaceMcpServerRequestSchema,
  DiscoverWorkspaceMcpRequestSchema,
  StartWorkspaceMcpOAuthRequestSchema,
  UpdateWorkspaceMcpServerRequestSchema,
  WorkspaceMcpCredentialsResponseSchema,
} from "@/contracts/schemas/workspace-mcp";
import { workspaceMcpService, type PublicOAuthCallbackOutcome } from "@/core/workspace-mcp-service";
import { isDomainError } from "@/domain/domain-error";
import { requireResourceOwnerUserId } from "@/context/user-context";
import {
  domainErrorResponse,
  errorResponse,
  requireWorkspace,
} from "../helpers";
import { parseAndValidate } from "../validation";
import { workspaceAdministrationOperation, workspaceOperation } from "../workspace-delegation";
import { excludeFromAllAutomation } from "../execution-automation";

const log = createLogger("api:workspace-mcp");

function mapMcpError(
  error: unknown,
  fallbackError: string,
  fallbackMessage: string,
  context?: { workspaceId?: string; serverId?: string; action?: string },
): Response {
  if (isDomainError(error)) {
    const statusByCode: Record<string, number> = {
      mcp_server_not_found: 404,
      mcp_oauth_transaction_not_found: 404,
      mcp_stdio_invalid: 400,
      mcp_url_required: 400,
      mcp_oauth_not_configured: 400,
      mcp_oauth_client_id_required: 400,
      mcp_oauth_endpoints_missing: 400,
      mcp_device_code_unsupported: 400,
      mcp_oauth_invalid_transaction: 400,
      mcp_oauth_confirmation_not_ready: 400,
      mcp_oauth_confirmation_mismatch: 400,
      mcp_oauth_state_mismatch: 400,
      mcp_oauth_code_missing: 400,
      mcp_oauth_provider_error: 400,
      mcp_oauth_transaction_expired: 400,
      mcp_discovery_failed: 502,
      mcp_oauth_registration_failed: 502,
      mcp_device_code_failed: 502,
      mcp_oauth_exchange_failed: 502,
      execution_host_capability_unavailable: 422,
    };
    const status = statusByCode[error.code];
    if (status !== undefined) {
      log.warn("Workspace MCP request failed", {
        ...context,
        code: error.code,
        status,
        message: error.message,
      });
      return errorResponse(error.code, error.message, status);
    }
  }
  log.error("Workspace MCP request failed unexpectedly", {
    ...context,
    fallbackError,
    error: error instanceof Error ? error.message : String(error),
  });
  return domainErrorResponse(error, {
    policy: "workspaces",
    fallback: {
      error: fallbackError,
      message: fallbackMessage,
      status: 500,
    },
  });
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderOAuthCallbackHtml(outcome: PublicOAuthCallbackOutcome): Response {
  let title = "Clanky MCP Sign-In";
  let bodyHtml = "";
  let status = 200;

  if (outcome.kind === "completed") {
    title = "Connected — Clanky";
    bodyHtml = `
      <div class="badge ok">Connected</div>
      <h1>${escapeHtml(outcome.serverName ?? "MCP Server")}</h1>
      <p>Sign-in completed. You can close this browser tab and return to Clanky.</p>
    `;
  } else if (outcome.kind === "confirmation_required") {
    title = "Confirm Sign-In — Clanky";
    bodyHtml = `
      <div class="badge warn">Confirmation required</div>
      <h1>Enter this code in Clanky</h1>
      <div class="code">${escapeHtml(outcome.confirmationCode ?? "")}</div>
      <p>Paste or type this code into the sign-in dialog in Clanky to finish connecting.</p>
    `;
  } else {
    status = 400;
    title = "Sign-In Failed — Clanky";
    bodyHtml = `
      <div class="badge err">Sign-in failed</div>
      <h1>${escapeHtml(outcome.errorTitle ?? "Sign-in failed")}</h1>
      <p>${escapeHtml(outcome.errorMessage ?? "Start sign-in again from Clanky.")}</p>
    `;
  }

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: #0f1115; color: #f3f4f6;
  }
  .card {
    max-width: 440px; width: 100%; padding: 28px; border-radius: 14px;
    background: #171a21; border: 1px solid #2a303c; box-sizing: border-box;
  }
  .badge {
    display: inline-block; font-size: 12px; font-weight: 600; padding: 4px 10px;
    border-radius: 999px; margin-bottom: 14px;
  }
  .ok { background: rgba(34,197,94,.16); color: #22c55e; }
  .warn { background: rgba(245,158,11,.16); color: #f59e0b; }
  .err { background: rgba(239,68,68,.16); color: #ef4444; }
  h1 { margin: 0 0 12px; font-size: 20px; line-height: 1.3; }
  p { margin: 0; font-size: 14px; line-height: 1.5; opacity: .85; }
  .code {
    margin: 18px 0; padding: 14px 16px; border-radius: 10px; border: 1px solid #334155;
    background: #0f172a; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 26px; font-weight: 700; letter-spacing: .16em; text-align: center;
    user-select: all;
  }
  @media (prefers-color-scheme: light) {
    body { background: #f8fafc; color: #0f172a; }
    .card { background: #ffffff; border-color: #e2e8f0; }
    .ok { color: #166534; }
    .warn { color: #92400e; }
    .err { color: #991b1b; }
    .code { background: #f1f5f9; border-color: #cbd5e1; }
  }
</style>
</head>
<body>
  <main class="card">${bodyHtml}</main>
</body>
</html>`;

  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
      "X-Frame-Options": "DENY",
    },
  });
}

export const workspaceMcpRoutes = defineRoutes({
  "/api/workspaces/:id/mcp-servers": {
    auth: "user",
    sameOrigin: "mutations",
    description: "List or create workspace-scoped MCP servers (remote HTTP or local stdio). Listing omits credential values; use GET /api/workspaces/:id/mcp-servers/:serverId/credentials to read saved credentials.",
    tags: ["workspaces", "mcp"],
    operations: {
      GET: {
        description: "List workspace MCP servers without credential values. Use GET /api/workspaces/:id/mcp-servers/:serverId/credentials to read saved tokens, headers, stdio env values, or OAuth secrets.",
        delegation: workspaceOperation("workspace"),
        automation: { policy: "read" },
      },
      POST: {
        description: "Create a workspace MCP server (remote HTTP or local stdio) with optional inline credentials or stdio env values.",
        delegation: workspaceAdministrationOperation("workspace"),
        requestSchema: CreateWorkspaceMcpServerRequestSchema,
        automation: { policy: "confirm", reason: "Creates a workspace MCP server (remote HTTP or local stdio) and optional credentials." },
      },
    },
    async GET(_req, ctx): Promise<Response> {
      const workspaceId = ctx.params["id"]!;
      const ws = await requireWorkspace(workspaceId);
      if (ws instanceof Response) return ws;
      try {
        const [servers, hostStatus] = await Promise.all([
          workspaceMcpService.listServers(workspaceId),
          workspaceMcpService.getExecutionHostStatus(workspaceId),
        ]);
        return Response.json({ servers, hostStatus });
      } catch (error) {
        return mapMcpError(error, "list_mcp_servers_failed", "Failed to list workspace MCP servers.", {
          action: "list",
          workspaceId,
        });
      }
    },
    async POST(req, ctx): Promise<Response> {
      const workspaceId = ctx.params["id"]!;
      const ws = await requireWorkspace(workspaceId);
      if (ws instanceof Response) return ws;
      const parsed = await parseAndValidate(CreateWorkspaceMcpServerRequestSchema, req);
      if (!parsed.success) return parsed.response;
      try {
        const server = await workspaceMcpService.createServer(
          workspaceId,
          parsed.data,
          requireResourceOwnerUserId(workspaceId),
        );
        return Response.json({ server }, { status: 201 });
      } catch (error) {
        return mapMcpError(error, "create_mcp_server_failed", "Failed to create MCP server.", {
          action: "create",
          workspaceId,
        });
      }
    },
  },

  "/api/workspaces/:id/mcp-servers/discover": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Discover remote MCP authentication metadata from the workspace execution host.",
    tags: ["workspaces", "mcp"],
    operations: {
      POST: {
        delegation: workspaceAdministrationOperation("workspace"),
        requestSchema: DiscoverWorkspaceMcpRequestSchema,
        automation: { policy: "read" },
      },
    },
    async POST(req, ctx): Promise<Response> {
      const workspaceId = ctx.params["id"]!;
      const ws = await requireWorkspace(workspaceId);
      if (ws instanceof Response) return ws;
      const parsed = await parseAndValidate(DiscoverWorkspaceMcpRequestSchema, req);
      if (!parsed.success) return parsed.response;
      try {
        const discovery = await workspaceMcpService.discoverServer(
          workspaceId,
          parsed.data.url,
          requireResourceOwnerUserId(workspaceId),
        );
        return Response.json({ discovery });
      } catch (error) {
        return mapMcpError(error, "discover_mcp_server_failed", "Failed to discover MCP server.", {
          action: "discover",
          workspaceId,
        });
      }
    },
  },

  "/api/workspaces/:id/mcp-servers/:serverId": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Read, update, or delete a workspace MCP server. GET omits credential values; use GET /api/workspaces/:id/mcp-servers/:serverId/credentials to read saved credentials.",
    tags: ["workspaces", "mcp"],
    operations: {
      GET: {
        description: "Read a workspace MCP server configuration without credential values. Use GET /api/workspaces/:id/mcp-servers/:serverId/credentials to read saved tokens, headers, stdio env values, or OAuth secrets.",
        delegation: workspaceOperation("workspace"),
        automation: { policy: "read" },
      },
      PATCH: {
        description: "Update workspace MCP server settings and optional inline credentials or stdio env values.",
        delegation: workspaceAdministrationOperation("workspace"),
        requestSchema: UpdateWorkspaceMcpServerRequestSchema,
        automation: { policy: "confirm", reason: "Modifies workspace MCP server settings and credentials." },
      },
      DELETE: {
        delegation: workspaceAdministrationOperation("workspace"),
        automation: { policy: "confirm", reason: "Deletes a workspace MCP server configuration." },
      },
    },
    async GET(_req, ctx): Promise<Response> {
      const workspaceId = ctx.params["id"]!;
      const serverId = ctx.params["serverId"]!;
      const ws = await requireWorkspace(workspaceId);
      if (ws instanceof Response) return ws;
      const server = await workspaceMcpService.getServer(workspaceId, serverId);
      if (!server) {
        return errorResponse("mcp_server_not_found", "MCP server not found.", 404);
      }
      return Response.json({ server });
    },
    async PATCH(req, ctx): Promise<Response> {
      const workspaceId = ctx.params["id"]!;
      const serverId = ctx.params["serverId"]!;
      const ws = await requireWorkspace(workspaceId);
      if (ws instanceof Response) return ws;
      const parsed = await parseAndValidate(UpdateWorkspaceMcpServerRequestSchema, req);
      if (!parsed.success) return parsed.response;
      try {
        const server = await workspaceMcpService.updateServer(
          workspaceId,
          serverId,
          parsed.data,
          requireResourceOwnerUserId(workspaceId),
        );
        return Response.json({ server });
      } catch (error) {
        return mapMcpError(error, "update_mcp_server_failed", "Failed to update MCP server.", {
          action: "update",
          workspaceId,
          serverId,
        });
      }
    },
    async DELETE(_req, ctx): Promise<Response> {
      const workspaceId = ctx.params["id"]!;
      const serverId = ctx.params["serverId"]!;
      const ws = await requireWorkspace(workspaceId);
      if (ws instanceof Response) return ws;
      try {
        const deleted = await workspaceMcpService.deleteServer(
          workspaceId,
          serverId,
          requireResourceOwnerUserId(workspaceId),
        );
        if (!deleted) {
          return errorResponse("mcp_server_not_found", "MCP server not found.", 404);
        }
        return Response.json({ deleted: true });
      } catch (error) {
        return mapMcpError(error, "delete_mcp_server_failed", "Failed to delete MCP server.", {
          action: "delete",
          workspaceId,
          serverId,
        });
      }
    },
  },

  "/api/workspaces/:id/mcp-servers/:serverId/credentials": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Read only the saved credentials for a workspace MCP server (bearer token, basic PAT, custom headers, stdio env values, or OAuth tokens/client secret). Returns JSON { \"authMode\": WorkspaceMcpAuthMode, \"transport\": WorkspaceMcpTransport, \"credentials\": WorkspaceMcpStoredCredentials | null }.",
    tags: ["workspaces", "mcp"],
    operations: {
      GET: {
        description: "Read only the saved credentials for a workspace MCP server (bearer token, basic PAT, custom headers, stdio env values, or OAuth tokens/client secret). Returns JSON { \"authMode\", \"transport\", \"credentials\" }.",
        delegation: workspaceAdministrationOperation("workspace"),
        responseSchema: WorkspaceMcpCredentialsResponseSchema,
        automation: { policy: "read" },
      },
    },
    async GET(_req, ctx): Promise<Response> {
      const workspaceId = ctx.params["id"]!;
      const serverId = ctx.params["serverId"]!;
      const ws = await requireWorkspace(workspaceId);
      if (ws instanceof Response) return ws;
      const result = await workspaceMcpService.getServerCredentials(workspaceId, serverId);
      if (!result) {
        return errorResponse("mcp_server_not_found", "MCP server not found.", 404);
      }
      return Response.json(result, { headers: { "Cache-Control": "no-store" } });
    },
  },

  "/api/workspaces/:id/mcp-servers/:serverId/verify": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Verify connectivity and list tools from a workspace MCP server via its execution host.",
    tags: ["workspaces", "mcp"],
    operations: {
      POST: {
        delegation: workspaceAdministrationOperation("workspace"),
        automation: { policy: "confirm", reason: "Verifies a workspace MCP server and tests its credentials from the execution host." },
      },
    },
    async POST(_req, ctx): Promise<Response> {
      const workspaceId = ctx.params["id"]!;
      const serverId = ctx.params["serverId"]!;
      const ws = await requireWorkspace(workspaceId);
      if (ws instanceof Response) return ws;
      try {
        const server = await workspaceMcpService.verifyServer(
          workspaceId,
          serverId,
          requireResourceOwnerUserId(workspaceId),
        );
        return Response.json({ server });
      } catch (error) {
        return mapMcpError(error, "verify_mcp_server_failed", "Failed to verify MCP server.", {
          action: "verify",
          workspaceId,
          serverId,
        });
      }
    },
  },

  "/api/workspaces/:id/mcp-servers/:serverId/oauth/start": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Start an OAuth PKCE or Device Code Flow sign-in transaction for a workspace MCP server.",
    tags: ["workspaces", "mcp"],
    operations: {
      POST: {
        delegation: workspaceAdministrationOperation("workspace"),
        requestSchema: StartWorkspaceMcpOAuthRequestSchema,
        automation: { policy: "confirm", reason: "Starts an OAuth sign-in transaction for a workspace MCP server." },
      },
    },
    async POST(req, ctx): Promise<Response> {
      const workspaceId = ctx.params["id"]!;
      const serverId = ctx.params["serverId"]!;
      const ws = await requireWorkspace(workspaceId);
      if (ws instanceof Response) return ws;
      const rawText = await req.text();
      let payload: unknown = {};
      if (rawText.trim().length > 0) {
        try {
          payload = JSON.parse(rawText);
        } catch {
          return errorResponse("invalid_json", "Request body must be valid JSON.", 400);
        }
      }
      const parsed = StartWorkspaceMcpOAuthRequestSchema.safeParse(payload);
      if (!parsed.success) {
        return errorResponse("validation_error", parsed.error.issues[0]?.message ?? "Invalid request.", 400);
      }
      const user = ctx.requireUser();
      const runtimeConfig = readRuntimeConfig({ appName: "Clanky", envPrefix: "CLANKY", appDirectoryName: ".clanky" });
      const originInfo = getRequestOriginInfo(req, runtimeConfig);
      const basePath = originInfo.pathPrefix && originInfo.pathPrefix !== "/"
        ? originInfo.pathPrefix.replace(/\/+$/, "")
        : "";
      const requestOrigin = `${originInfo.origin || new URL(req.url).origin}${basePath}`;
      try {
        const result = await workspaceMcpService.startOAuth(
          workspaceId,
          serverId,
          user.id,
          requestOrigin,
          parsed.data,
        );
        return Response.json(result);
      } catch (error) {
        return mapMcpError(error, "start_mcp_oauth_failed", "Failed to start MCP OAuth sign-in.", {
          action: "oauth_start",
          workspaceId,
          serverId,
        });
      }
    },
  },

  "/api/workspaces/:id/mcp-servers/:serverId/oauth/complete": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Complete an OAuth PKCE transaction using a confirmation code, pasted redirect URL, or authorization code.",
    tags: ["workspaces", "mcp"],
    operations: {
      POST: {
        delegation: workspaceAdministrationOperation("workspace"),
        requestSchema: CompleteWorkspaceMcpOAuthRequestSchema,
        automation: { policy: "confirm", reason: "Completes an OAuth sign-in transaction for a workspace MCP server." },
      },
    },
    async POST(req, ctx): Promise<Response> {
      const workspaceId = ctx.params["id"]!;
      const serverId = ctx.params["serverId"]!;
      const ws = await requireWorkspace(workspaceId);
      if (ws instanceof Response) return ws;
      const parsed = await parseAndValidate(CompleteWorkspaceMcpOAuthRequestSchema, req);
      if (!parsed.success) return parsed.response;
      const user = ctx.requireUser();
      try {
        const server = await workspaceMcpService.completeOAuth(
          workspaceId,
          serverId,
          user.id,
          parsed.data,
        );
        return Response.json({ server });
      } catch (error) {
        return mapMcpError(error, "complete_mcp_oauth_failed", "Failed to complete MCP OAuth sign-in.", {
          action: "oauth_complete",
          workspaceId,
          serverId,
        });
      }
    },
  },

  "/api/workspaces/:id/mcp-servers/:serverId/oauth/transactions/:transactionId": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Inspect or cancel an in-progress OAuth transaction for a workspace MCP server.",
    tags: ["workspaces", "mcp"],
    operations: {
      GET: {
        delegation: workspaceOperation("workspace"),
        automation: { policy: "read" },
      },
      DELETE: {
        delegation: workspaceAdministrationOperation("workspace"),
        automation: { policy: "write" },
      },
    },
    async GET(_req, ctx): Promise<Response> {
      const workspaceId = ctx.params["id"]!;
      const serverId = ctx.params["serverId"]!;
      const transactionId = ctx.params["transactionId"]!;
      const ws = await requireWorkspace(workspaceId);
      if (ws instanceof Response) return ws;
      const user = ctx.requireUser();
      try {
        const status = workspaceMcpService.getOAuthTransactionStatus(
          workspaceId,
          serverId,
          transactionId,
          user.id,
        );
        return Response.json({ transaction: status });
      } catch (error) {
        return mapMcpError(error, "mcp_oauth_status_failed", "Failed to read OAuth transaction status.", {
          action: "oauth_status",
          workspaceId,
          serverId,
        });
      }
    },
    async DELETE(_req, ctx): Promise<Response> {
      const workspaceId = ctx.params["id"]!;
      const serverId = ctx.params["serverId"]!;
      const transactionId = ctx.params["transactionId"]!;
      const ws = await requireWorkspace(workspaceId);
      if (ws instanceof Response) return ws;
      const user = ctx.requireUser();
      workspaceMcpService.cancelOAuthTransaction(workspaceId, serverId, transactionId, user.id);
      return Response.json({ cancelled: true });
    },
  },

  "/api/workspaces/:id/mcp-servers/:serverId/oauth/disconnect": {
    auth: "user",
    sameOrigin: "mutations",
    description: "Clear stored OAuth tokens for a workspace MCP server.",
    tags: ["workspaces", "mcp"],
    operations: {
      POST: {
        delegation: workspaceAdministrationOperation("workspace"),
        automation: { policy: "confirm", reason: "Clears stored workspace MCP OAuth credentials." },
      },
    },
    async POST(_req, ctx): Promise<Response> {
      const workspaceId = ctx.params["id"]!;
      const serverId = ctx.params["serverId"]!;
      const ws = await requireWorkspace(workspaceId);
      if (ws instanceof Response) return ws;
      try {
        const server = await workspaceMcpService.disconnectOAuth(
          workspaceId,
          serverId,
          requireResourceOwnerUserId(workspaceId),
        );
        return Response.json({ server });
      } catch (error) {
        return mapMcpError(error, "disconnect_mcp_oauth_failed", "Failed to disconnect MCP OAuth session.", {
          action: "oauth_disconnect",
          workspaceId,
          serverId,
        });
      }
    },
  },
});

export const workspaceMcpOAuthCallbackRoutes = defineRoutes({
  "/api/mcp/oauth/callback": {
    auth: "optional",
    sameOrigin: "never",
    description: "Receive OAuth authorization code redirects for workspace MCP sign-in.",
    tags: ["workspaces", "mcp", "oauth"],
    operations: {
      GET: {
        automation: excludeFromAllAutomation(
          "infrastructure",
          "Browser OAuth redirect callback, not an API automation operation.",
        ),
      },
    },
    async GET(req, ctx): Promise<Response> {
      const url = new URL(req.url);
      const outcome = await workspaceMcpService.handlePublicOAuthCallback(
        {
          code: url.searchParams.get("code"),
          state: url.searchParams.get("state"),
          error: url.searchParams.get("error"),
          errorDescription: url.searchParams.get("error_description"),
        },
        ctx.user?.id ?? null,
      );
      return renderOAuthCallbackHtml(outcome);
    },
  },
});
