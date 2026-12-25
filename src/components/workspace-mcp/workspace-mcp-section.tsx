/**
 * Workspace Settings MCP Servers category panel.
 */

import { useState } from "react";
import {
  ConfirmModal,
  DataList,
  DataListRow,
  EmptyState,
  ErrorState,
  FormSection,
  LoadingState,
  Modal,
  useLiveQuery,
  useToast,
  type BadgeVariant,
} from "@pablozaiden/webapp/web";
import { CLANKY_REALTIME_RESOURCES } from "@/shared/realtime";
import type {
  WorkspaceMcpAuthMode,
  WorkspaceMcpServer,
  WorkspaceMcpStatus,
  WorkspaceMcpTransport,
} from "@/shared/workspace-mcp";
import {
  deleteWorkspaceMcpServer,
  disconnectWorkspaceMcpOAuth,
  listWorkspaceMcpServers,
  verifyWorkspaceMcpServer,
  type WorkspaceMcpListResponse,
} from "../../lib/workspace-mcp-api";
import { Badge, Button, StatusBadge } from "../common";
import { WorkspaceMcpServerEditorModal } from "./workspace-mcp-server-editor-modal";
import { WorkspaceMcpSignInModal } from "./workspace-mcp-sign-in-modal";

function getMcpStatusVariant(status: WorkspaceMcpStatus): BadgeVariant {
  switch (status) {
    case "connected":
      return "success";
    case "pending_auth":
      return "info";
    case "auth_required":
      return "warning";
    case "error":
      return "error";
    case "disconnected":
    default:
      return "default";
  }
}

function getMcpStatusLabel(
  status: WorkspaceMcpStatus,
  transport: WorkspaceMcpTransport = "http",
): string {
  switch (status) {
    case "connected":
      return transport === "stdio" ? "Ready" : "Connected";
    case "pending_auth":
      return "Pending sign-in";
    case "auth_required":
      return "Sign-in required";
    case "error":
      return "Error";
    case "disconnected":
    default:
      return transport === "stdio" ? "Configured" : "Not connected";
  }
}

function formatStdioCommandSummary(server: WorkspaceMcpServer): string {
  const command = server.stdio?.command ?? "";
  const args = server.stdio?.args ?? [];
  return [command, ...args].filter(Boolean).join(" ");
}

function getAuthModeLabel(mode: WorkspaceMcpAuthMode): string {
  switch (mode) {
    case "oauth":
      return "OAuth";
    case "basic_pat":
      return "Basic";
    case "bearer":
      return "Bearer";
    case "custom_headers":
      return "Headers";
    case "none":
    default:
      return "No auth";
  }
}

export function WorkspaceMcpSection({ workspaceId }: { workspaceId: string }) {
  const toast = useToast();
  const query = useLiveQuery<WorkspaceMcpListResponse>({
    load: async (signal) => await listWorkspaceMcpServers(workspaceId, signal),
    realtime: {
      resources: [CLANKY_REALTIME_RESOURCES.workspaces, CLANKY_REALTIME_RESOURCES.mesh],
    },
    deps: [workspaceId],
  });

  const [editorOpen, setEditorOpen] = useState(false);
  const [editingServer, setEditingServer] = useState<WorkspaceMcpServer | null>(null);
  const [signInServer, setSignInServer] = useState<WorkspaceMcpServer | null>(null);
  const [inspectServer, setInspectServer] = useState<WorkspaceMcpServer | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<WorkspaceMcpServer | null>(null);
  const [busyServerId, setBusyServerId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  const servers = query.data?.servers ?? [];
  const hostStatus = query.data?.hostStatus;
  const workerReady = Boolean(hostStatus?.available && hostStatus?.supportsWorkspaceMcp);

  async function handleVerify(server: WorkspaceMcpServer): Promise<void> {
    if (busyServerId) return;
    setBusyServerId(server.id);
    try {
      const updated = await verifyWorkspaceMcpServer(workspaceId, server.id);
      if (updated.status === "connected") {
        toast.success(`${server.name}: ${updated.tools.length} tools verified.`);
      } else if (updated.status === "auth_required") {
        toast.error(`${server.name} requires sign-in.`);
      } else {
        toast.error(updated.lastError ?? `Could not verify ${server.name}.`);
      }
      await query.refresh();
    } catch (failure) {
      toast.error(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusyServerId(null);
    }
  }

  async function handleDisconnect(server: WorkspaceMcpServer): Promise<void> {
    if (busyServerId) return;
    setBusyServerId(server.id);
    try {
      await disconnectWorkspaceMcpOAuth(workspaceId, server.id);
      toast.success(`${server.name} disconnected.`);
      await query.refresh();
    } catch (failure) {
      toast.error(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusyServerId(null);
    }
  }

  async function handleConfirmDelete(): Promise<void> {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    try {
      await deleteWorkspaceMcpServer(workspaceId, deleteTarget.id);
      toast.success(`${deleteTarget.name} deleted.`);
      setDeleteTarget(null);
      await query.refresh();
    } catch (failure) {
      toast.error(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setDeleting(false);
    }
  }

  return (
    <FormSection title="MCP Servers" settingId="ws-mcp-servers">
      <div className="space-y-4">
        <div className="flex flex-wrap justify-end gap-2">
          <Button
            type="button"
            onClick={() => {
              setEditingServer(null);
              setEditorOpen(true);
            }}
          >
            Add MCP Server
          </Button>
        </div>

        {!query.data && !query.error ? <LoadingState title="Loading MCP servers" /> : null}
        {query.error ? <ErrorState title="MCP servers unavailable" description={String(query.error)} /> : null}
        {hostStatus && !workerReady ? (
          <ErrorState
            title={!hostStatus.available ? "Execution host offline" : "Execution host update required"}
            description={hostStatus.reason ?? "The workspace execution host cannot run MCP operations."}
          />
        ) : null}

        {query.data ? (
          <DataList>
            {servers.length > 0 ? servers.map((server) => {
              const rowBusy = busyServerId === server.id;
              const isStdio = server.transport === "stdio";
              const metaParts = isStdio
                ? [
                    formatStdioCommandSummary(server),
                    "Local",
                    `${server.tools.length} ${server.tools.length === 1 ? "tool" : "tools"}`,
                  ].filter(Boolean)
                : [
                    server.url,
                    getAuthModeLabel(server.authMode),
                    `${server.tools.length} ${server.tools.length === 1 ? "tool" : "tools"}`,
                  ];
              return (
                <DataListRow
                  key={server.id}
                  title={server.name}
                  description={server.lastError ? `${metaParts.join(" · ")} — ${server.lastError}` : metaParts.join(" · ")}
                  onClick={server.tools.length > 0 ? () => setInspectServer(server) : undefined}
                  badge={
                    <div className="flex items-center gap-1.5">
                      <StatusBadge variant={getMcpStatusVariant(server.status)} className="normal-case">
                        {getMcpStatusLabel(server.status, server.transport)}
                      </StatusBadge>
                      {!server.enabled ? <Badge variant="default" appearance="text">Disabled</Badge> : null}
                    </div>
                  }
                  actions={
                    <div className="flex flex-wrap items-center justify-end gap-1">
                      {!isStdio && server.authMode === "oauth" ? (
                        <Button
                          type="button"
                          size="sm"
                          disabled={!workerReady || rowBusy}
                          onClick={() => setSignInServer(server)}
                        >
                          {server.status === "connected" ? "Reconnect" : "Sign In"}
                        </Button>
                      ) : null}
                      {!isStdio && server.authMode === "oauth" && server.hasCredentials ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={busyServerId !== null}
                          onClick={() => void handleDisconnect(server)}
                        >
                          Disconnect
                        </Button>
                      ) : null}
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={!workerReady || busyServerId !== null}
                        loading={rowBusy}
                        onClick={() => void handleVerify(server)}
                      >
                        Test
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={rowBusy}
                        onClick={() => {
                          setEditingServer(server);
                          setEditorOpen(true);
                        }}
                      >
                        Edit
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        tone="danger"
                        disabled={rowBusy}
                        onClick={() => setDeleteTarget(server)}
                      >
                        Delete
                      </Button>
                    </div>
                  }
                />
              );
            }) : (
              <EmptyState title="No MCP servers" />
            )}
          </DataList>
        ) : null}
      </div>

      <WorkspaceMcpServerEditorModal
        workspaceId={workspaceId}
        isOpen={editorOpen}
        server={editingServer}
        workerReady={workerReady}
        onClose={() => {
          setEditorOpen(false);
          setEditingServer(null);
        }}
        onSaved={(saved, options) => {
          setEditorOpen(false);
          setEditingServer(null);
          void query.refresh();
          if (options.startSignIn && saved.transport === "http" && saved.authMode === "oauth") {
            setSignInServer(saved);
          }
        }}
      />

      <WorkspaceMcpSignInModal
        workspaceId={workspaceId}
        server={signInServer}
        onClose={() => setSignInServer(null)}
        onConnected={() => {
          void query.refresh();
        }}
      />

      <Modal
        isOpen={Boolean(inspectServer)}
        onClose={() => setInspectServer(null)}
        title={inspectServer ? `${inspectServer.name} tools` : "Tools"}
        footer={<Button type="button" onClick={() => setInspectServer(null)}>Done</Button>}
      >
        {inspectServer ? (
          <DataList>
            {inspectServer.tools.map((tool) => (
              <DataListRow
                key={tool.name}
                title={tool.name}
                description={tool.description}
              />
            ))}
          </DataList>
        ) : null}
      </Modal>

      <ConfirmModal
        isOpen={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => void handleConfirmDelete()}
        title={deleteTarget ? `Delete ${deleteTarget.name}?` : "Delete MCP server?"}
        message={
          deleteTarget?.transport === "stdio"
            ? "Configuration and stored environment variables for this MCP server will be permanently removed from this workspace."
            : "Stored credentials and OAuth tokens for this MCP server will be permanently removed from this workspace."
        }
        confirmLabel="Delete"
        variant="danger"
        loading={deleting}
      />
    </FormSection>
  );
}
