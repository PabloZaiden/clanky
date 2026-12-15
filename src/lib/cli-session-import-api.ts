/**
 * Client API helpers for discovering and importing external provider CLI
 * sessions from execution hosts into Clanky workspace chats.
 */

import {
  getExecutionHostSourceId,
  type ExecutionHostRef,
} from "@/shared/execution-host";
import type { Chat } from "@/shared/chat";
import type { ListCliSessionsResult } from "@/shared/cli-session-import";
import type {
  ImportCliSessionRequest,
  ListCliSessionsQuery,
} from "@/contracts/schemas/cli-session-import";
import { apiRequest } from "./api-client";

function cliSessionsBasePath(host: ExecutionHostRef): string {
  const id = getExecutionHostSourceId(host);
  return `/api/execution-hosts/${encodeURIComponent(host.kind)}/${encodeURIComponent(id)}/cli-sessions`;
}

export async function listExecutionHostCliSessions(
  host: ExecutionHostRef,
  query: ListCliSessionsQuery,
  signal?: AbortSignal,
): Promise<ListCliSessionsResult> {
  const params = new URLSearchParams();
  params.set("provider", query.provider);
  if (query.search && query.search.trim().length > 0) {
    params.set("search", query.search.trim());
  }
  if (query.directory && query.directory.trim().length > 0) {
    params.set("directory", query.directory.trim());
  }
  if (query.cursor && query.cursor.trim().length > 0) {
    params.set("cursor", query.cursor.trim());
  }
  if (query.limit !== undefined) {
    params.set("limit", String(query.limit));
  }
  return await apiRequest<ListCliSessionsResult>(
    `${cliSessionsBasePath(host)}?${params.toString()}`,
    {
      signal,
      action: "List CLI sessions",
      fallbackMessage: "Failed to list CLI sessions.",
    },
  );
}

export async function importCliSession(
  request: ImportCliSessionRequest,
  signal?: AbortSignal,
): Promise<Chat> {
  return await apiRequest<Chat>("/api/chats/import-cli-session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(request),
    signal,
    action: "Import CLI session",
    fallbackMessage: "Failed to import CLI session.",
  });
}
