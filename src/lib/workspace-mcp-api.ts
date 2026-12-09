/**
 * Client API helpers for workspace-scoped remote MCP servers and OAuth flows.
 */

import type {
  CompleteWorkspaceMcpOAuthRequest,
  CreateWorkspaceMcpServerRequest,
  StartWorkspaceMcpOAuthRequest,
  UpdateWorkspaceMcpServerRequest,
} from "@/contracts/schemas/workspace-mcp";
import type {
  WorkspaceMcpDiscoveryResult,
  WorkspaceMcpOAuthStartResult,
  WorkspaceMcpOAuthTransactionStatus,
  WorkspaceMcpServer,
} from "@/shared/workspace-mcp";
import { apiRequest } from "./api-client";

export interface WorkspaceMcpHostStatus {
  available: boolean;
  supportsWorkspaceMcp: boolean;
  reason?: string;
}

export interface WorkspaceMcpListResponse {
  servers: WorkspaceMcpServer[];
  hostStatus: WorkspaceMcpHostStatus;
}

function basePath(workspaceId: string): string {
  return `/api/workspaces/${encodeURIComponent(workspaceId)}/mcp-servers`;
}

function serverPath(workspaceId: string, serverId: string): string {
  return `${basePath(workspaceId)}/${encodeURIComponent(serverId)}`;
}

export async function listWorkspaceMcpServers(
  workspaceId: string,
  signal?: AbortSignal,
): Promise<WorkspaceMcpListResponse> {
  return await apiRequest<WorkspaceMcpListResponse>(basePath(workspaceId), {
    signal,
    action: "List workspace MCP servers",
    fallbackMessage: "Failed to load MCP servers.",
  });
}

export async function discoverWorkspaceMcpServer(
  workspaceId: string,
  url: string,
): Promise<WorkspaceMcpDiscoveryResult> {
  const response = await apiRequest<{ discovery: WorkspaceMcpDiscoveryResult }>(
    `${basePath(workspaceId)}/discover`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
      action: "Discover MCP server",
      fallbackMessage: "Failed to discover MCP server.",
    },
  );
  return response.discovery;
}

export async function createWorkspaceMcpServer(
  workspaceId: string,
  input: CreateWorkspaceMcpServerRequest,
): Promise<WorkspaceMcpServer> {
  const response = await apiRequest<{ server: WorkspaceMcpServer }>(basePath(workspaceId), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
    action: "Add MCP server",
    fallbackMessage: "Failed to add MCP server.",
  });
  return response.server;
}

export async function updateWorkspaceMcpServer(
  workspaceId: string,
  serverId: string,
  input: UpdateWorkspaceMcpServerRequest,
): Promise<WorkspaceMcpServer> {
  const response = await apiRequest<{ server: WorkspaceMcpServer }>(
    serverPath(workspaceId, serverId),
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
      action: "Update MCP server",
      fallbackMessage: "Failed to update MCP server.",
    },
  );
  return response.server;
}

export async function deleteWorkspaceMcpServer(
  workspaceId: string,
  serverId: string,
): Promise<void> {
  await apiRequest<{ deleted: true }>(serverPath(workspaceId, serverId), {
    method: "DELETE",
    action: "Delete MCP server",
    fallbackMessage: "Failed to delete MCP server.",
  });
}

export async function verifyWorkspaceMcpServer(
  workspaceId: string,
  serverId: string,
): Promise<WorkspaceMcpServer> {
  const response = await apiRequest<{ server: WorkspaceMcpServer }>(
    `${serverPath(workspaceId, serverId)}/verify`,
    {
      method: "POST",
      action: "Test MCP server",
      fallbackMessage: "Failed to verify MCP server.",
    },
  );
  return response.server;
}

export async function startWorkspaceMcpOAuth(
  workspaceId: string,
  serverId: string,
  input: StartWorkspaceMcpOAuthRequest = {},
): Promise<WorkspaceMcpOAuthStartResult> {
  return await apiRequest<WorkspaceMcpOAuthStartResult>(
    `${serverPath(workspaceId, serverId)}/oauth/start`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
      action: "Start MCP sign-in",
      fallbackMessage: "Failed to start MCP OAuth sign-in.",
    },
  );
}

export async function completeWorkspaceMcpOAuth(
  workspaceId: string,
  serverId: string,
  input: CompleteWorkspaceMcpOAuthRequest,
): Promise<WorkspaceMcpServer> {
  const response = await apiRequest<{ server: WorkspaceMcpServer }>(
    `${serverPath(workspaceId, serverId)}/oauth/complete`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
      action: "Complete MCP sign-in",
      fallbackMessage: "Failed to complete MCP OAuth sign-in.",
    },
  );
  return response.server;
}

export async function getWorkspaceMcpOAuthTransaction(
  workspaceId: string,
  serverId: string,
  transactionId: string,
): Promise<WorkspaceMcpOAuthTransactionStatus> {
  const response = await apiRequest<{ transaction: WorkspaceMcpOAuthTransactionStatus }>(
    `${serverPath(workspaceId, serverId)}/oauth/transactions/${encodeURIComponent(transactionId)}`,
    {
      action: "Check MCP sign-in status",
      fallbackMessage: "Failed to check sign-in status.",
    },
  );
  return response.transaction;
}

export async function cancelWorkspaceMcpOAuthTransaction(
  workspaceId: string,
  serverId: string,
  transactionId: string,
): Promise<void> {
  await apiRequest<{ cancelled: true }>(
    `${serverPath(workspaceId, serverId)}/oauth/transactions/${encodeURIComponent(transactionId)}`,
    {
      method: "DELETE",
      action: "Cancel MCP sign-in",
      fallbackMessage: "Failed to cancel sign-in.",
    },
  );
}

export async function disconnectWorkspaceMcpOAuth(
  workspaceId: string,
  serverId: string,
): Promise<WorkspaceMcpServer> {
  const response = await apiRequest<{ server: WorkspaceMcpServer }>(
    `${serverPath(workspaceId, serverId)}/oauth/disconnect`,
    {
      method: "POST",
      action: "Disconnect MCP server",
      fallbackMessage: "Failed to disconnect MCP server.",
    },
  );
  return response.server;
}
