/**
 * Inline chat banner shown only when one or more enabled workspace MCP servers
 * require interactive re-authentication.
 */

import { useState } from "react";
import { useLiveQuery } from "@pablozaiden/webapp/web";
import { CLANKY_REALTIME_RESOURCES } from "@/shared/realtime";
import type { WorkspaceMcpServer } from "@/shared/workspace-mcp";
import { listWorkspaceMcpServers, type WorkspaceMcpListResponse } from "../../lib/workspace-mcp-api";
import { Button } from "../common";
import { WorkspaceMcpSignInModal } from "../workspace-mcp";

export interface ChatMcpAuthBannerProps {
  workspaceId: string | null;
  readOnly?: boolean;
}

export function ChatMcpAuthBanner({ workspaceId, readOnly = false }: ChatMcpAuthBannerProps) {
  const [signInServer, setSignInServer] = useState<WorkspaceMcpServer | null>(null);
  const query = useLiveQuery<WorkspaceMcpListResponse>({
    load: async (signal) => {
      if (!workspaceId) {
        return { servers: [], hostStatus: { available: false, supportsWorkspaceMcp: false } };
      }
      return await listWorkspaceMcpServers(workspaceId, signal);
    },
    enabled: Boolean(workspaceId) && !readOnly,
    realtime: { resources: [CLANKY_REALTIME_RESOURCES.workspaces] },
    deps: [workspaceId, readOnly],
  });

  if (!workspaceId || readOnly) return null;

  const authRequiredServers = (query.data?.servers ?? []).filter(
    (server) => server.enabled && server.status === "auth_required",
  );
  if (authRequiredServers.length === 0) return null;

  const workerReady = Boolean(
    query.data?.hostStatus.available && query.data?.hostStatus.supportsWorkspaceMcp,
  );

  return (
    <>
      <div
        role="status"
        className="border-t border-amber-200 bg-amber-50 px-4 py-2.5 text-sm dark:border-amber-900/60 dark:bg-amber-950/30"
      >
        <div className="mx-auto max-w-4xl space-y-2">
          {authRequiredServers.map((server) => (
            <div
              key={server.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-200 bg-white px-3 py-2 shadow-sm dark:border-amber-900/70 dark:bg-neutral-900"
            >
              <div className="min-w-0 flex-1">
                <span className="font-medium text-amber-900 dark:text-amber-200">
                  {server.name} requires sign-in
                </span>
                {server.lastError ? (
                  <p className="mt-0.5 truncate text-xs text-amber-800 dark:text-amber-300">
                    {server.lastError}
                  </p>
                ) : null}
              </div>
              {server.authMode === "oauth" ? (
                <Button
                  type="button"
                  size="sm"
                  disabled={!workerReady}
                  onClick={() => setSignInServer(server)}
                >
                  Sign In
                </Button>
              ) : null}
            </div>
          ))}
        </div>
      </div>

      <WorkspaceMcpSignInModal
        workspaceId={workspaceId}
        server={signInServer}
        onClose={() => setSignInServer(null)}
        onConnected={() => {
          void query.refresh();
        }}
      />
    </>
  );
}
